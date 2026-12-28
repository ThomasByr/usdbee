use crate::emit_or_warn;
use crate::export_util::{percent_decode, validate_export};
use crate::fetcher::get_usdbee_cache_dir;
use crate::models::{ProgressEvent, UsdDependencyNode, UsdSceneData};
use crate::parser::{resolve_remote_dependencies, DependencyScan};
use crate::path_suggest::{read_dir_entries, suggest_dir_entries_inner, SuggestEntries};
use crate::stage::StageInfo;
use crate::usdz::{expand_home, extract_archive};

use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::Path;
use tauri::ipc::{InvokeBody, Request};
use tauri::{Emitter, Manager};
use tauri_plugin_dialog::DialogExt;

/// The readable refusal a second open receives while one runs. It is not a
/// load failure: it reaches the frontend through the usd-load-refused
/// event (plus the command's Err for path opens), never usd-load-error —
/// a load-error would trip the first open's failure restoration.
pub const OPEN_IN_FLIGHT_MESSAGE: &str =
    "A USD file is already opening. Wait for it to finish before opening another.";

/// The dialog flow's failure channel: gate refusals are filtered out because
/// usd-load-refused already carried the notice.
pub(crate) fn dialog_load_error(err: &str) -> Option<String> {
    if err == OPEN_IN_FLIGHT_MESSAGE {
        None
    } else {
        Some(err.to_string())
    }
}

/// Serializes opens at the source: the native menu's dialog cannot be
/// intercepted from JS, so the backend refuses a second load while one is
/// running. The frontend's own slot spans tab adoption, so the JS listener
/// still guards the gap after this gate releases.
#[derive(Default)]
pub struct LoadGate {
    claimed: std::sync::atomic::AtomicBool,
}

impl LoadGate {
    pub fn claim(&self) -> Option<GateClaim<'_>> {
        if self
            .claimed
            .compare_exchange(
                false,
                true,
                std::sync::atomic::Ordering::AcqRel,
                std::sync::atomic::Ordering::Acquire,
            )
            .is_ok()
        {
            Some(GateClaim(self))
        } else {
            None
        }
    }
}

/// Released on drop (also on panic), so the gate can never leak.
pub struct GateClaim<'a>(&'a LoadGate);

impl Drop for GateClaim<'_> {
    fn drop(&mut self) {
        self.0
            .claimed
            .store(false, std::sync::atomic::Ordering::Release);
    }
}

#[tauri::command]
pub async fn trigger_open_usd_dialog(app: tauri::AppHandle) -> Result<(), String> {
    app.dialog()
        .file()
        .add_filter("USD Files", &["usd", "usda", "usdc", "usdz"])
        .pick_file(move |file_path| {
            if let Some(path) = file_path {
                let path_str = path.to_string();
                let app_clone = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = process_usd_file(app_clone.clone(), path_str).await {
                        if let Some(e) = dialog_load_error(&e) {
                            log::error!("Error loading USD: {}", e);
                            let _ = app_clone.emit("usd-load-error", e);
                        }
                    }
                });
            }
        });
    Ok(())
}

static EXTRACTION_NONCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn extraction_dir_for(root: &Path, input_path: &str, nonce: u64) -> std::path::PathBuf {
    let mut hasher = DefaultHasher::new();
    input_path.hash(&mut hasher);
    let hash = hasher.finish();
    root.join("extracted").join(format!(
        "{:016x}-{:x}-{:x}",
        hash,
        std::process::id(),
        nonce
    ))
}

async fn unpack_usdz(path: &str) -> Result<(String, std::path::PathBuf), String> {
    let p_str = path.to_string();
    let res = tauri::async_runtime::spawn_blocking(
        move || -> Result<(String, std::path::PathBuf), String> {
            let p = Path::new(&p_str);
            let file = fs::File::open(p).map_err(|e| e.to_string())?;

            let nonce = EXTRACTION_NONCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let out_dir = extraction_dir_for(&get_usdbee_cache_dir(), &p_str, nonce);

            if out_dir.exists() {
                let _ = fs::remove_dir_all(&out_dir);
            }

            let mut archive = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
            extract_archive(&mut archive, &out_dir).map(|root| (root, out_dir))
        },
    )
    .await;

    match res {
        Ok(Ok(res)) => Ok(res),
        Ok(Err(e)) => Err(e),
        Err(e) => Err(e.to_string()),
    }
}

// The shared open orchestration for the dialog flow and the path-based
// command: emits the full usd-load-* event stream (start/progress/scene-
// loaded/stage-opened) and returns the opened stage's info. Refused while
// another load runs; the readable refusal reaches the frontend through
// the usd-load-refused event (and the command's Err for path opens).
async fn process_usd_file<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
) -> Result<StageInfo, String> {
    let gate = app.state::<LoadGate>();
    let Some(_claim) = gate.claim() else {
        let _ = app.emit("usd-load-refused", OPEN_IN_FLIGHT_MESSAGE);
        return Err(OPEN_IN_FLIGHT_MESSAGE.to_string());
    };
    process_usd_file_inner(&app, path).await
}

async fn process_usd_file_inner<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    path: String,
) -> Result<StageInfo, String> {
    // `~` is expanded once, here: the events, the scene's root_file, the stage
    // open and the returned StageInfo must all name the same path. A relative
    // argument (a CLI launch) is made absolute for the same reason: OpenUSD
    // reports the root layer identifier as absolute, so the frontend's
    // root comparison would drop this open's own stage-opened event.
    let file_path = expand_home(&path);
    let file_path = std::path::absolute(&file_path).unwrap_or(file_path);
    let mut path = file_path.to_string_lossy().into_owned();

    emit_or_warn(app, "usd-load-start", path.clone());

    emit_or_warn(
        app,
        "usd-load-progress",
        ProgressEvent {
            stage: "Opening File".into(),
            percent: 5,
        },
    );

    if !file_path.exists() {
        return Err("File does not exist".into());
    }

    let mut is_usdz = false;
    let mut extracted_dir = None;

    if file_path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_lowercase()
        == "usdz"
    {
        is_usdz = true;
        emit_or_warn(
            app,
            "usd-load-progress",
            ProgressEvent {
                stage: "Unpacking USDZ Archive...".into(),
                percent: 10,
            },
        );

        let (new_path, out_d) = unpack_usdz(&file_path.to_string_lossy()).await?;
        path = new_path;
        extracted_dir = Some(out_d);
    }

    emit_or_warn(
        app,
        "usd-load-progress",
        ProgressEvent {
            stage: "Opening Stage".into(),
            percent: 15,
        },
    );

    let app_state = app.state::<crate::omniverse::AppState>();
    let server_url = app_state
        .omniverse_server
        .lock()
        .map_err(|e| format!("Failed to read omniverse server URL: {}", e))?
        .clone();

    let (scan, stage_info) = match tauri::async_runtime::spawn_blocking({
        let p_str = path.clone();
        let stage_app = app.clone();
        // The open's cleanup-owned extraction dir: the owner thread
        // records it and deletes it on close_stage (the session layer file
        // it knows on its own).
        let open_extraction_dir = extracted_dir.clone();
        move || -> Result<(DependencyScan, crate::stage::StageInfo), String> {
            let handle = std::thread::Builder::new()
                .stack_size(32 * 1024 * 1024)
                .name("usd_deps_parser".into())
                .spawn(move || {
                    let stage_state = stage_app.state::<crate::stage::StageState>();
                    let stage_info = stage_state.open(
                        Path::new(&p_str),
                        is_usdz,
                        is_usdz.then_some(file_path.as_path()),
                        open_extraction_dir.as_deref(),
                    )?;
                    // The scan runs against the stage the open already
                    // parsed, then the remote fetches; both stay off the
                    // async runtime.
                    let scan =
                        dependencies_after_open(&stage_state, stage_info.stage_id, &server_url)?;
                    Ok((scan, stage_info))
                })
                .map_err(|e| format!("Failed to spawn parser thread: {}", e))?;
            handle.join().map_err(|_| PARSER_PANICKED.to_string())?
        }
    })
    .await
    {
        Ok(Ok(result)) => result,
        Ok(Err(e)) => return Err(e),
        Err(e) => return Err(format!("Stack overflow or extraction failed: {}", e)),
    };

    let mut dependencies: HashMap<String, UsdDependencyNode> = scan
        .entries
        .into_iter()
        .map(|entry| (entry.key, entry.node))
        .collect();

    // Fallback: If this was a USDZ archive, simply pre-populate all extracted files into dependencies.
    // Three.js loads the patched blob via object URL, which loses directory context. The URLModifier
    // REQUIRES files to precisely exist in the dependencies map to map back to physical disk.
    // Sometimes the parser misses nested texture paths inside the binary tokens. Walking guarantees it.
    if is_usdz {
        if let Some(out_dir) = extracted_dir {
            for entry in walkdir::WalkDir::new(&out_dir)
                .into_iter()
                .filter_map(|e| e.ok())
                .filter(|e| e.file_type().is_file())
            {
                let mut absolute_dep = entry
                    .path()
                    .canonicalize()
                    .unwrap_or_else(|_| entry.path().to_path_buf());

                // Strip UNC prefix which breaks pathdiff and threejs
                let abs_str = absolute_dep
                    .to_string_lossy()
                    .replace("\\\\?\\", "")
                    .replace("//?/", "");
                absolute_dep = std::path::PathBuf::from(&abs_str);

                let mut out_dir_clean = out_dir.canonicalize().unwrap_or_else(|_| out_dir.clone());
                let out_str = out_dir_clean
                    .to_string_lossy()
                    .replace("\\\\?\\", "")
                    .replace("//?/", "");
                out_dir_clean = std::path::PathBuf::from(&out_str);

                let relative_to_root = pathdiff::diff_paths(&absolute_dep, &out_dir_clean)
                    .unwrap_or_else(|| absolute_dep.clone());

                let rel_str = relative_to_root.to_string_lossy().replace("\\", "/");

                let size = fs::metadata(&absolute_dep).map(|m| m.len()).ok();

                dependencies.entry(rel_str.clone()).or_insert_with(|| {
                    crate::models::UsdDependencyNode {
                        path: abs_str.replace("\\", "/"),
                        resolved: true,
                        size_bytes: size,
                        fallback_color: None,
                        error_msg: None,
                    }
                });
            }
        }
    }

    emit_or_warn(
        app,
        "usd-load-progress",
        ProgressEvent {
            stage: "Finalizing Metadata".into(),
            percent: 40,
        },
    );

    let scene = UsdSceneData {
        root_file: path,
        stage_id: stage_info.stage_id,
        dependencies,
    };

    emit_or_warn(
        app,
        "usd-load-progress",
        ProgressEvent {
            stage: "Dispatching Frame".into(),
            percent: 45,
        },
    );
    emit_or_warn(app, "usd-scene-loaded", scene);
    emit_or_warn(app, "usd-stage-opened", &stage_info);
    Ok(stage_info)
}

// The panic message the parser thread's `join` failure already produces.
const PARSER_PANICKED: &str = "The USD parser thread panicked";

/// Runs the open's post-open dependency work behind a panic guard.
///
/// The stage, its session layer file and its extraction dir are all live by
/// the time this work starts, so a panic here would escape as a `join` error
/// and leave them alive for the rest of the session. A panic fails the load
/// like an error does, with the same message the join path reports.
fn guard_post_open<F>(
    stage_state: &crate::stage::StageState,
    stage_id: u64,
    pass: F,
) -> Result<DependencyScan, String>
where
    F: FnOnce() -> Result<DependencyScan, String>,
{
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(pass))
        .unwrap_or_else(|_| Err(PARSER_PANICKED.to_string()));
    if result.is_err() {
        if let Err(e) = stage_state.close_stage(stage_id) {
            log::warn!("could not close the stage of a failed load: {}", e);
        }
    }
    result
}

// The open orchestration's post-open dependency work: the owner's scan
// (against the layers the open already parsed) and then the remote fetches.
// A failure of either aborts the load (Phase 0 ruling), and the stage opened
// ahead of the scan must not outlive it — before the scan moved behind the
// open, a failed scan never left a stage behind.
fn dependencies_after_open(
    stage_state: &crate::stage::StageState,
    stage_id: u64,
    server_url: &str,
) -> Result<DependencyScan, String> {
    guard_post_open(stage_state, stage_id, || {
        stage_state.get_dependencies(stage_id).and_then(|mut scan| {
            resolve_remote_dependencies(&mut scan, server_url)?;
            Ok(scan)
        })
    })
}

// Path-based open (drag-drop, recent files): the SAME orchestration the
// dialog flow runs — usdz extraction, dependency scan + remote fetch,
// fallback-color population, usd-load-* events — with the error returned
// to the caller instead of the usd-load-error event.
#[tauri::command]
pub async fn open_usd_file_path<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
) -> Result<StageInfo, String> {
    process_usd_file(app, path).await
}

#[tauri::command]
pub async fn read_file_bytes(path: String) -> Result<Vec<u8>, String> {
    std::fs::read(&path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_export_file(request: Request<'_>) -> Result<u64, String> {
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes,
        InvokeBody::Json(_) => return Err("save_export_file requires a raw body".into()),
    };
    let encoded = request
        .headers()
        .get("x-usdbee-path")
        .ok_or_else(|| "missing x-usdbee-path header".to_string())?
        .to_str()
        .map_err(|_| "x-usdbee-path header is not ASCII".to_string())?;
    let path = percent_decode(encoded);
    validate_export(&path, bytes)?;
    std::fs::write(&path, bytes).map_err(|e| format!("failed to write {path}: {e}"))?;
    Ok(bytes.len() as u64)
}

/// Directory listing for the palette's path completion. A bad path is empty
/// suggestions, never an error, so typing never flashes a failure.
#[tauri::command]
pub async fn suggest_dir_entries(prefix: String) -> Result<SuggestEntries, String> {
    let home = std::env::home_dir().unwrap_or_default();
    Ok(suggest_dir_entries_inner(&prefix, &home, read_dir_entries))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn failed_remote_load_leaves_no_open_stage() {
        use crate::fetcher::{cached_path_for, get_usdbee_cache_dir};
        use crate::stage::{noop_sink, StageState};
        use std::io::Read;

        // A dependency server that refuses the download.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut head = [0; 1024];
                let _ = stream.read(&mut head);
                let _ = stream.write_all(
                    b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                );
            }
        });

        // The download cache outlives the run, so the URL carries this
        // process's id and its entry is evicted like the parser tests do.
        let url = format!(
            "http://127.0.0.1:{}/remote_{}/tex.png",
            port,
            std::process::id()
        );
        let _ = fs::remove_file(cached_path_for(&url, &get_usdbee_cache_dir()));
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("remote_root.usda");
        fs::write(
            &root,
            format!("#usda 1.0\ndef \"R\"\n{{\n    asset t = @{}@\n}}\n", url),
        )
        .unwrap();

        let state = StageState::new(noop_sink());
        let info = state
            .open(&root, false, None, None)
            .expect("the stage opens before the scan runs");

        let error = dependencies_after_open(&state, info.stage_id, "")
            .err()
            .expect("a failed dependency download must abort the load");
        assert!(
            error.contains("Failed to download"),
            "the error must stay user-readable, got: {}",
            error
        );
        assert!(
            state.sender(info.stage_id).is_err(),
            "the aborted load must not leave its stage open"
        );
        assert!(state.list_stages().unwrap().is_empty());
    }

    #[test]
    fn panicked_post_open_pass_leaves_no_open_stage() {
        use crate::stage::{noop_sink, StageState};

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("plain.usda");
        fs::write(&root, "#usda 1.0\ndef \"R\"\n{\n}\n").unwrap();

        let state = StageState::new(noop_sink());
        let info = state
            .open(&root, false, None, None)
            .expect("the stage opens before the pass runs");

        let error = guard_post_open(&state, info.stage_id, || panic!("scan exploded"))
            .err()
            .expect("a panicked pass must fail the load, not escape the thread");
        assert_eq!(
            error, PARSER_PANICKED,
            "the panic surfaces as the join path's error"
        );
        assert!(
            state.sender(info.stage_id).is_err(),
            "a panicked load must not leave its stage open"
        );
        assert!(state.list_stages().unwrap().is_empty());
    }

    fn export_mock_app() -> tauri::App<tauri::test::MockRuntime> {
        tauri::test::mock_builder()
            .invoke_handler(tauri::generate_handler![save_export_file])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app should build")
    }

    fn encode_uri_component(value: &str) -> String {
        value
            .bytes()
            .map(|b| match b {
                b'A'..=b'Z'
                | b'a'..=b'z'
                | b'0'..=b'9'
                | b'-'
                | b'_'
                | b'.'
                | b'!'
                | b'~'
                | b'*'
                | b'\''
                | b'('
                | b')' => (b as char).to_string(),
                _ => format!("%{b:02X}"),
            })
            .collect()
    }

    fn export_call(
        app: &tauri::App<tauri::test::MockRuntime>,
        body: tauri::ipc::InvokeBody,
        path: Option<&str>,
    ) -> Result<tauri::ipc::InvokeResponseBody, String> {
        let webview = tauri::WebviewWindowBuilder::new(app, "main", Default::default())
            .build()
            .expect("mock webview should build");
        let mut headers = tauri::http::HeaderMap::new();
        if let Some(path) = path {
            headers.insert(
                "x-usdbee-path",
                encode_uri_component(path).parse().expect("header value"),
            );
        }
        tauri::test::get_ipc_response(
            &webview,
            tauri::webview::InvokeRequest {
                cmd: "save_export_file".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: if cfg!(any(windows, target_os = "android")) {
                    "http://tauri.localhost"
                } else {
                    "tauri://localhost"
                }
                .parse()
                .expect("url"),
                body,
                headers,
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
        .map_err(|value| match value {
            serde_json::Value::String(message) => message,
            other => other.to_string(),
        })
    }

    #[test]
    fn save_export_file_accepts_whitelisted_png() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Café 漢字.png");
        let app = export_mock_app();

        let written = export_call(
            &app,
            tauri::ipc::InvokeBody::Raw(b"png data".to_vec()),
            Some(path.to_string_lossy().as_ref()),
        )
        .expect("whitelisted png export must succeed")
        .deserialize::<u64>()
        .expect("export returns bytes written");

        assert_eq!(written, 8);
        assert_eq!(std::fs::read(&path).unwrap(), b"png data");
    }

    #[test]
    fn save_export_file_rejects_json_body() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("out.png");
        let app = export_mock_app();

        let err = export_call(
            &app,
            tauri::ipc::InvokeBody::Json(serde_json::json!({})),
            Some(path.to_string_lossy().as_ref()),
        )
        .expect_err("json body must fail");

        assert!(err.contains("raw"), "readable error: {err}");
        assert!(!path.exists(), "rejected export must not be written");
    }

    #[test]
    fn load_gate_serializes_concurrent_claims() {
        let gate = LoadGate::default();
        let first = gate.claim().expect("first claim must succeed");
        assert!(gate.claim().is_none(), "a second claim must be refused");
        drop(first);
        assert!(gate.claim().is_some(), "release must reopen the gate");
    }

    #[test]
    fn gate_refusal_never_rides_the_dialog_failure_channel() {
        assert_eq!(dialog_load_error(OPEN_IN_FLIGHT_MESSAGE), None);
        assert_eq!(
            dialog_load_error("File does not exist"),
            Some("File does not exist".to_string())
        );
    }

    #[test]
    fn extraction_dir_is_unique_per_open() {
        let root = Path::new("/cache");
        let first = extraction_dir_for(root, "/models/scene.usdz", 0);

        assert_eq!(first, extraction_dir_for(root, "/models/scene.usdz", 0));
        assert!(first.starts_with(root.join("extracted")));
        assert_ne!(first, extraction_dir_for(root, "/models/scene.usdz", 1));
        assert_ne!(first, extraction_dir_for(root, "/models/other.usdz", 0));
    }
}
