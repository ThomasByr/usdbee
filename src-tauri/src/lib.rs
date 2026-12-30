mod app_info;
pub mod audio;
pub mod cameras;
mod cli;
mod commands;
mod export_util;
pub mod exr_decode;
pub mod exr_texture;
mod fetcher;
pub mod gpu_prefs;
mod ipc;
pub use commands::{open_usd_file_path, LoadGate, OPEN_IN_FLIGHT_MESSAGE};
pub use fetcher::get_usdbee_cache_dir;
pub mod lights;
mod logging;
pub mod materials;
mod models;
pub mod mtlx;
mod omniverse;
pub use omniverse::AppState;
pub mod parser;
mod path_suggest;
mod resolver;
pub mod skinning;
pub mod stage;
pub mod tessellation;
mod updater_prefs;
mod usdz;
pub mod values;
pub mod video_encode;
pub mod webkit_compat;
mod window_state;

use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::Emitter;
use tauri::{
    menu::{CheckMenuItemBuilder, MenuBuilder, MenuItemBuilder, SubmenuBuilder},
    Manager,
};

// The menu emits events the page listens for, so a click that lands before the
// page mounts would be lost. The page calls `frontend_ready` once its listeners
// are registered. A click that arrives before that is held in `pending_about`
// (the last one wins) and flushed by that call.
struct FrontendReady {
    ready: AtomicBool,
    pending_about: std::sync::Mutex<Option<AboutRequest>>,
}

// `check` starts an update check; `full` picks the About dialog over the
// compact update one.
#[derive(Clone, Copy, serde::Serialize)]
struct AboutRequest {
    check: bool,
    full: bool,
}

pub(crate) fn emit_or_warn<R: tauri::Runtime, S: serde::Serialize + Clone>(
    app: &tauri::AppHandle<R>,
    event: &str,
    payload: S,
) {
    if let Err(e) = app.emit(event, payload) {
        log::warn!("Failed to emit {event}: {e}");
    }
}

fn emit_open_about(app: &tauri::AppHandle, request: AboutRequest) {
    emit_or_warn(app, "open-about", request);
}

fn self_update_supported(os: &str, appimage: Option<&str>) -> bool {
    os != "linux" || appimage.is_some()
}

#[tauri::command]
fn is_self_update_supported() -> bool {
    self_update_supported(
        std::env::consts::OS,
        std::env::var("APPIMAGE").ok().as_deref(),
    )
}

#[tauri::command]
fn save_window_state(app: tauri::AppHandle) -> Result<(), String> {
    window_state::save(&app)
}

#[tauri::command]
fn show_main_window(window: tauri::WebviewWindow) -> Result<(), String> {
    window_state::restore_and_show(&window)
}

#[tauri::command]
fn frontend_ready(app: tauri::AppHandle, state: tauri::State<'_, FrontendReady>) {
    // Flag and flush under one lock: a click landing between the two lands in
    // `pending_about` before the take, or sees the flag after it.
    let pending = {
        let mut pending_about = state
            .pending_about
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        state.ready.store(true, Ordering::SeqCst);
        pending_about.take()
    };
    if let Some(request) = pending {
        emit_open_about(&app, request);
    }
}

fn build_system_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    let open_item = MenuItemBuilder::with_id("file_open", "Open USD File...")
        .accelerator("CmdOrCtrl+O")
        .build(app)?;

    let export_item = MenuItemBuilder::with_id("file_export", "Export...")
        .accelerator("CmdOrCtrl+E")
        .build(app)?;

    let save_item = MenuItemBuilder::with_id("file_save", "Save...")
        .accelerator("CmdOrCtrl+S")
        .build(app)?;

    let file_submenu = SubmenuBuilder::new(app, "File")
        .item(&open_item)
        .item(&save_item)
        .item(&export_item)
        .build()?;

    let check_updates =
        MenuItemBuilder::with_id("about_check_updates", "Check for Updates...").build(app)?;
    let auto_check =
        CheckMenuItemBuilder::with_id("about_auto_check", "Check automatically on startup")
            .checked(updater_prefs::stored_auto_check(app))
            .build(app)?;
    let about_info = MenuItemBuilder::with_id("about_info", "About usdbee").build(app)?;

    let about_submenu = SubmenuBuilder::new(app, "About")
        .item(&check_updates)
        .item(&auto_check)
        .separator()
        .item(&about_info)
        .build()?;

    MenuBuilder::new(app)
        .item(&file_submenu)
        .item(&about_submenu)
        .build()
}

#[derive(Debug)]
enum CliStartup {
    Help,
    Launch(cli::LaunchOptions),
    Error(String),
}

fn classify_cli_args(args: &[String]) -> CliStartup {
    if cli::wants_help(args) {
        return CliStartup::Help;
    }
    match cli::parse_launch_args(args) {
        Ok(options) => CliStartup::Launch(options),
        Err(message) => CliStartup::Error(message),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let args: Vec<String> = match std::env::args_os()
        .skip(1)
        .map(|arg| arg.into_string())
        .collect::<Result<Vec<_>, _>>()
    {
        Ok(args) => args,
        Err(_) => {
            let _ = writeln!(
                std::io::stderr().lock(),
                "usdbee: command-line arguments must be valid UTF-8"
            );
            std::process::exit(1);
        }
    };
    let launch_options = match classify_cli_args(&args) {
        CliStartup::Help => {
            let _ = writeln!(std::io::stdout().lock(), "{}", cli::USAGE);
            std::process::exit(0);
        }
        CliStartup::Error(message) => {
            let _ = writeln!(std::io::stderr().lock(), "{message}");
            std::process::exit(1);
        }
        CliStartup::Launch(options) => options,
    };
    // Must run before Tauri starts: the web process reads the variable at spawn.
    let webkit_report = webkit_compat::init();
    // Must run before Tauri creates the webview: WebView2 reads the arguments at spawn.
    let gpu_report = gpu_prefs::init();
    const CACHE_MAX_AGE: std::time::Duration = std::time::Duration::from_secs(30 * 24 * 60 * 60);
    // Detached janitor: best effort, retried on next boot; a refused thread spawn skips cleanup this session.
    let _ = std::thread::Builder::new()
        .name("cache-evict".into())
        .spawn(move || {
            let evicted = match std::time::SystemTime::now().checked_sub(CACHE_MAX_AGE) {
                Some(cutoff) => fetcher::evict_cache_older_than(cutoff),
                None => 0,
            };
            if evicted > 0 {
                log::info!("Evicted {} stale cache files", evicted);
            }
        });

    let app = match tauri::Builder::default()
        .plugin(logging::plugin())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .on_window_event(window_state::on_window_event)
        .setup(move |app| {
            log::info!("{}", webkit_report.reason);
            log::info!("GPU preference: {}", gpu_report.stored_mode.label());
            app.manage(launch_options);
            app.manage(LoadGate::default());
            app.manage(ipc::video::VideoEncodeState::default());
            app.manage(window_state::WindowStateStore::load(app.handle()));
            app.manage(FrontendReady {
                ready: AtomicBool::new(false),
                pending_about: std::sync::Mutex::new(None),
            });
            let handle = app.handle().clone();
            app.manage(stage::StageState::new(std::sync::Arc::new(
                move |stage_id: u64, paths: &[String]| {
                    emit_or_warn(
                        &handle,
                        "usd-stage-changed",
                        serde_json::json!({ "stage_id": stage_id, "paths": paths }),
                    );
                },
            )));
            let initial_url = omniverse::load_omniverse_url_from_disk();
            app.manage(omniverse::AppState {
                omniverse_server: std::sync::Mutex::new(initial_url),
            });

            let handle = app.handle();
            let menu = build_system_menu(handle)?;
            app.set_menu(menu)?;

            app.on_menu_event(move |app_handle, event| {
                log::debug!("Menu event: {:?}", event.id());
                if event.id() == "file_open" {
                    let app_clone = app_handle.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = commands::trigger_open_usd_dialog(app_clone).await;
                    });
                } else if event.id() == "file_save" {
                    emit_or_warn(app_handle, "open-save-dialog", "show");
                } else if event.id() == "file_export" {
                    log::debug!("Emitting open-export-modal to frontend...");
                    emit_or_warn(app_handle, "open-export-modal", "show");
                } else if event.id() == "about_auto_check" {
                    // The click already flipped the native tick; persist what it now shows.
                    // A failed read must not be written back as "off": that would drop the
                    // user's preference.
                    let Some(item) = updater_prefs::auto_check_tick(app_handle) else {
                        log::warn!("Failed to read the startup check preference");
                        return;
                    };
                    let enabled = match item.is_checked() {
                        Ok(checked) => checked,
                        Err(e) => {
                            log::warn!("Failed to read the startup check preference: {e}");
                            return;
                        }
                    };
                    if let Err(e) = updater_prefs::apply_auto_check(app_handle, enabled) {
                        log::warn!("Failed to save the startup check preference: {e}");
                    }
                } else if event.id() == "about_check_updates" || event.id() == "about_info" {
                    let request = AboutRequest {
                        check: event.id() == "about_check_updates",
                        full: event.id() == "about_info",
                    };
                    let state = app_handle.state::<FrontendReady>();
                    let mut pending_about = state
                        .pending_about
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    if !state.ready.load(Ordering::SeqCst) {
                        *pending_about = Some(request);
                        return;
                    }
                    drop(pending_about);
                    emit_open_about(app_handle, request);
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::trigger_open_usd_dialog,
            commands::open_usd_file_path,
            commands::read_file_bytes,
            commands::save_export_file,
            commands::suggest_dir_entries,
            ipc::stage::open_usd_path,
            ipc::stage::close_stage,
            ipc::stage::list_stages,
            ipc::stage::get_stage_tree,
            ipc::stage::get_prim_details,
            ipc::stage::list_variant_sets,
            ipc::stage::get_scene_manifest,
            ipc::stage::get_audio_sources,
            ipc::stage::get_time_codes,
            ipc::stage::get_geometry_data,
            ipc::stage::get_geometry_batch,
            ipc::stage::get_animated_pose,
            ipc::stage::get_animated_pose_batch,
            ipc::stage::get_material_data,
            ipc::stage::get_material_batch,
            ipc::stage::get_stage_lights,
            ipc::stage::get_stage_cameras,
            ipc::stage::set_attribute_value,
            ipc::stage::set_attribute_values,
            ipc::stage::set_attribute_values_batch,
            ipc::stage::set_prim_metadata,
            ipc::stage::set_variant_selection,
            ipc::stage::set_prim_texture,
            ipc::stage::get_edit_target,
            ipc::stage::set_edit_target,
            ipc::stage::list_dirty_layers,
            ipc::stage::save_layers,
            ipc::stage::save_stage_as_usdz,
            ipc::stage::undo_stage_edit,
            ipc::stage::redo_stage_edit,
            ipc::stage::get_undo_state,
            ipc::stage::export_layer_text,
            ipc::stage::import_layer_text,
            ipc::stage::list_stage_layers,
            mtlx::get_mtlx_document,
            exr_texture::get_exr_texture,
            omniverse::set_omniverse_url,
            omniverse::get_omniverse_url,
            cli::get_launch_options,
            is_self_update_supported,
            save_window_state,
            show_main_window,
            frontend_ready,
            app_info::app_build_info,
            updater_prefs::get_update_auto_check,
            updater_prefs::set_update_auto_check,
            webkit_compat::compat_status,
            webkit_compat::set_compat_pref,
            gpu_prefs::gpu_status,
            gpu_prefs::set_gpu_pref,
            ipc::video::video_encode_start,
            ipc::video::video_encode_frame,
            ipc::video::video_encode_audio,
            ipc::video::video_encode_finish,
            ipc::video::video_encode_abort
        ])
        .build(tauri::generate_context!())
    {
        Ok(app) => app,
        Err(error) => {
            let _ = writeln!(
                std::io::stderr().lock(),
                "usdbee: failed to start the application: {error}"
            );
            std::process::exit(1);
        }
    };
    app.run(|app_handle, event| match event {
        tauri::RunEvent::MainEventsCleared => window_state::commit_pending(app_handle),
        tauri::RunEvent::Exit => {
            let _ = window_state::save(app_handle);
        }
        _ => {}
    });
}

#[cfg(test)]
mod updater_support_tests {
    use super::self_update_supported;

    #[test]
    fn windows_and_macos_always_support_self_update() {
        assert!(self_update_supported("windows", None));
        assert!(self_update_supported("macos", None));
    }

    #[test]
    fn linux_supports_self_update_only_inside_appimage() {
        assert!(!self_update_supported("linux", None));
        assert!(self_update_supported("linux", Some("/tmp/usdbee.AppImage")));
    }
}

#[cfg(test)]
mod csp_tests {
    use serde_json::Value;

    #[test]
    fn script_src_permits_bundled_webassembly() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tauri.conf.json");
        let config: Value = serde_json::from_str(
            &std::fs::read_to_string(path).expect("tauri.conf.json should be readable"),
        )
        .expect("tauri.conf.json should be valid JSON");
        let csp = config["app"]["security"]["csp"]
            .as_str()
            .expect("app.security.csp should be a string");
        let script_src = csp
            .split(';')
            .map(str::trim)
            .find(|directive| directive.starts_with("script-src "))
            .expect("CSP should have a script-src directive");
        let tokens: Vec<&str> = script_src.split_whitespace().collect();
        assert!(tokens.contains(&"'self'"), "script-src: {script_src}");
        assert!(
            tokens.contains(&"'wasm-unsafe-eval'"),
            "script-src: {script_src}"
        );
        // MaterialX embind glue builds invokers with `new Function`, which
        // needs 'unsafe-eval'; 'wasm-unsafe-eval' does not cover it.
        assert!(
            tokens.contains(&"'unsafe-eval'"),
            "script-src: {script_src}"
        );
    }
}

#[cfg(test)]
mod cli_bootstrap_tests {
    use super::{classify_cli_args, CliStartup};

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|arg| arg.to_string()).collect()
    }

    #[test]
    fn help_flags_classify_as_help() {
        assert!(matches!(
            classify_cli_args(&args(&["--help"])),
            CliStartup::Help
        ));
        assert!(matches!(
            classify_cli_args(&args(&["-h"])),
            CliStartup::Help
        ));
    }

    #[test]
    fn unknown_flag_classifies_as_error() {
        match classify_cli_args(&args(&["--definitely-bad-flag"])) {
            CliStartup::Error(message) => assert!(!message.is_empty()),
            other => panic!("expected an error, got {other:?}"),
        }
    }

    #[test]
    fn plain_file_classifies_as_launch() {
        match classify_cli_args(&args(&["scene.usda"])) {
            CliStartup::Launch(options) => {
                assert_eq!(options.files, vec!["scene.usda".to_string()])
            }
            other => panic!("expected a launch, got {other:?}"),
        }
    }
}
