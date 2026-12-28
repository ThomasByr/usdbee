use crate::fetcher::{fetch_and_cache_url, get_usdbee_cache_dir};
use crate::models::UsdDependencyNode;
use crate::mtlx::{document_paths, image_paths, read_document};
use crate::omniverse::resolve_omniverse_uri;

use openusd::usd::Stage;
use openusd::usd_utils::{all_dependencies, Root};
use std::fs;
use std::path::{Path, PathBuf};

/// One dependency of a scanned scene, in the shape the `usd-scene-loaded`
/// event's dependency map already consumes.
#[derive(Debug)]
pub struct DependencyEntry {
    /// Map key: the root-relative path, or the original remote URL.
    pub key: String,
    pub node: UsdDependencyNode,
}

/// What a scene depends on, in openusd's discovery order: layers first,
/// then other assets, then unresolvable paths.
pub struct DependencyScan {
    pub root: PathBuf,
    pub entries: Vec<DependencyEntry>,
    /// `true` when the walk met an asset openusd cannot read: a layer format or
    /// an asset expansion, answered from the stage's layer stack instead.
    pub degraded: bool,
}

/// Scans every layer and asset `root` reaches, through openusd's
/// `all_dependencies`. Local paths are reported in full; remote
/// dependencies (http(s), omniverse) are reported as pending entries that
/// [`resolve_remote_dependencies`] fetches.
///
/// This opens its own stage: the standalone scan the tests drive. The app
/// scans the stage its owner already opened, through
/// [`dependency_scan_from_stage`].
pub fn scan_dependencies(root: &Path) -> Result<DependencyScan, String> {
    let root = root
        .canonicalize()
        .map_err(|e| format!("Failed to resolve {}: {}", root.display(), e))?;
    let root_str = clean(&root.to_string_lossy());

    let stage = Stage::open(&root_str)
        .map_err(|e| format!("Failed to open USD stage {}: {}", root_str, e))?;
    dependency_scan_from_stage(&stage, &root)
}

/// [`scan_dependencies`] over a stage that is already open, which is what
/// the stage owner calls: `all_dependencies` walks the layers the
/// open already parsed instead of re-reading the root layer. `root` must be
/// the stage's root layer identifier (the resolver's canonical path), whose
/// directory the entry keys are relative to.
pub fn dependency_scan_from_stage(stage: &Stage, root: &Path) -> Result<DependencyScan, String> {
    let root = without_verbatim(root);
    let root_str = clean(&root.to_string_lossy());
    let root_dir = root.parent().unwrap_or(Path::new(""));
    let deps = match all_dependencies(stage, Root::Path(&root_str)) {
        Ok(deps) => deps,
        // The stage opened this far, so the walk only failed on an asset
        // openusd cannot read: a layer format its registry leaves unregistered
        // (`.mtlx`), or a path it cannot expand (a clip template, a variable
        // expression). Answer from the layer stack, plus the MaterialX
        // documents the walk never reached.
        Err(openusd::Error::UnsupportedFormat(identifier)) => {
            return Ok(degraded_scan(stage, &root, Some(&identifier)))
        }
        Err(openusd::Error::Dependency(openusd::usd_utils::DependencyError::Unsupported {
            ..
        })) => return Ok(degraded_scan(stage, &root, None)),
        Err(e) => {
            return Err(format!(
                "Failed to compute dependencies of {}: {}",
                root_str, e
            ))
        }
    };

    // layers[0] is the root itself; the entries are what it reaches.
    let mut entries = Vec::new();
    for identifier in deps.layers.iter().skip(1).chain(&deps.assets) {
        entries.push(resolved_entry(identifier, root_dir));
    }
    for identifier in &deps.unresolved {
        if let Some(url) = remote_url(identifier) {
            entries.push(DependencyEntry {
                key: url.clone(),
                node: UsdDependencyNode {
                    path: url,
                    resolved: false,
                    size_bytes: None,
                    fallback_color: None,
                    error_msg: None,
                },
            });
        } else {
            entries.push(DependencyEntry {
                key: relative_key(identifier, root_dir),
                node: UsdDependencyNode {
                    path: clean(identifier),
                    resolved: false,
                    size_bytes: None,
                    fallback_color: None,
                    error_msg: if is_shader_source(identifier) {
                        None
                    } else {
                        Some("File not found at resolved location".to_string())
                    },
                },
            });
        }
    }

    Ok(DependencyScan {
        root: root.to_path_buf(),
        entries,
        degraded: false,
    })
}

/// The degraded answer to a walk an unreadable asset stopped: the stage's own
/// layer stack, without the root layer (the full walk leaves it out too) and
/// without the session layers (bookkeeping, not scene content).
/// shortcut: assets of healthy layers (e.g. a root-layer PNG) are not
/// rediscovered when an `.mdl` arc or a clip template stops the walk, and the
/// assets of a MaterialX document are only the images it names (no UDIM
/// expansion); upgrade when openusd's format registry reads MaterialX and its
/// walk expands these paths (openusd issues #214/#215) and the full walk
/// succeeds again.
fn layer_stack_scan(stage: &Stage, root: &Path) -> DependencyScan {
    let root_dir = root.parent().unwrap_or(Path::new(""));
    let root_id = clean(&root.to_string_lossy());
    let session = stage.session_layer().map(|layer| clean(layer.identifier()));
    let entries = stage
        .layer_identifiers()
        .iter()
        .map(|identifier| clean(identifier))
        .filter(|identifier| *identifier != root_id && Some(identifier) != session.as_ref())
        .map(|identifier| resolved_entry(&identifier, root_dir))
        .collect();

    DependencyScan {
        root: root.to_path_buf(),
        entries,
        degraded: true,
    }
}

/// The degraded answer to a walk an unreadable asset stopped: the layer stack,
/// plus every MaterialX document the stage references and the images those
/// name. Which asset aborted the walk must not decide what the scan reports, so
/// the documents come from the stage; `unreadable` is added for an arc no
/// composed prim carries.
fn degraded_scan(stage: &Stage, root: &Path, unreadable: Option<&str>) -> DependencyScan {
    let root_dir = root.parent().unwrap_or(Path::new(""));
    let mut scan = layer_stack_scan(stage, root);
    let mut documents = document_paths(stage);
    documents.extend(
        unreadable
            .filter(|identifier| is_materialx(identifier))
            .map(String::from),
    );
    for document in documents {
        for entry in materialx_entries(&document, root_dir) {
            if !scan.entries.iter().any(|known| known.key == entry.key) {
                scan.entries.push(entry);
            }
        }
    }
    scan
}

/// MaterialX documents are the one layer format the scan reads itself, so its
/// images are dependencies of the scene even though openusd cannot open it.
fn is_materialx(identifier: &str) -> bool {
    identifier.to_ascii_lowercase().ends_with(".mtlx")
}

/// The MaterialX document openusd could not read as a layer, and the images it
/// names: the files a renderer needs, which the layer stack alone loses.
fn materialx_entries(document: &str, root_dir: &Path) -> Vec<DependencyEntry> {
    let base_dir = Path::new(document).parent().unwrap_or(Path::new(""));
    let mut entries = vec![asset_entry(document, root_dir)];
    if let Ok(text) = read_document(document) {
        entries.extend(
            image_paths(&text, base_dir)
                .iter()
                .map(|image| asset_entry(image, root_dir)),
        );
    }
    entries
}

/// An asset the walk never probed: a MaterialX image or the document itself,
/// anchored to the scene but not resolved by openusd. A missing one is reported
/// unresolved without an error, as an MDL library is: a document naming
/// textures usdbee cannot check is unsupported, not broken.
fn asset_entry(identifier: &str, root_dir: &Path) -> DependencyEntry {
    let size = fs::metadata(identifier).map(|m| m.len()).ok();
    DependencyEntry {
        key: relative_key(identifier, root_dir),
        node: UsdDependencyNode {
            path: clean(identifier),
            resolved: size.is_some(),
            size_bytes: size,
            fallback_color: None,
            error_msg: None,
        },
    }
}

/// Shader-source assets are dependencies USD records but usdbee cannot read
/// them: the viewport renders UsdPreviewSurface only, so an MDL file is
/// unsupported rather than broken. Reporting it as a missing file turns every
/// Isaac/Omniverse export into a load error.
fn is_shader_source(identifier: &str) -> bool {
    identifier.to_ascii_lowercase().ends_with(".mdl")
}

fn resolved_entry(identifier: &str, root_dir: &Path) -> DependencyEntry {
    let identifier = clean(identifier);
    let size = fs::metadata(&identifier).map(|m| m.len()).ok();
    let package_relative = openusd::ar::is_package_relative_path(&identifier);
    let (resolved, error_msg) = if package_relative {
        (true, None)
    } else {
        (
            size.is_some(),
            size.is_none()
                .then(|| "File not found at resolved location".to_string()),
        )
    };
    DependencyEntry {
        key: relative_key(&identifier, root_dir),
        node: UsdDependencyNode {
            path: identifier,
            resolved,
            size_bytes: size,
            fallback_color: None,
            error_msg,
        },
    }
}

/// Cap on remote dependencies one load may fetch.
const MAX_REMOTE_DEPENDENCIES: usize = 32;

/// Fetches the remote dependencies a scan found into the download cache.
/// A failed fetch aborts the whole load: the caller turns this error into a
/// usd-load-error event instead of a silently unresolved dependency.
pub fn resolve_remote_dependencies(
    scan: &mut DependencyScan,
    server_url: &str,
) -> Result<(), String> {
    let remote_count = scan.entries.iter().filter(|e| is_remote(&e.key)).count();
    if remote_count == 0 {
        return Ok(());
    }
    if remote_count > MAX_REMOTE_DEPENDENCIES {
        return Err(format!(
            "Refusing to resolve {} remote dependencies: limit is {}",
            remote_count, MAX_REMOTE_DEPENDENCIES
        ));
    }
    let cache_dir = get_usdbee_cache_dir();
    fs::create_dir_all(&cache_dir)
        .map_err(|e| format!("Failed to create cache directory: {}", e))?;

    for entry in &mut scan.entries {
        if !is_remote(&entry.key) {
            continue;
        }
        let url = &entry.key;
        let target = if url.starts_with("omni://") || url.starts_with("omniverse://") {
            resolve_omniverse_uri(url, server_url)
        } else {
            url.clone()
        };

        let absolute_dep = fetch_and_cache_url(&target, &cache_dir)?;
        let resolved = absolute_dep.exists();
        let size = if resolved {
            fs::metadata(&absolute_dep).map(|m| m.len()).ok()
        } else {
            None
        };

        entry.node.path = clean(&absolute_dep.to_string_lossy());
        entry.node.resolved = resolved;
        entry.node.size_bytes = size;
    }
    Ok(())
}

/// The `http(s)`/omniverse URL an unresolved identifier names, if any.
/// openusd's resolver reads `http://a/b` as the relative path `http:/a/b`:
/// `Resolver::uri_schemes` is empty for `DefaultResolver` and for
/// `CacheResolver` (ar.rs 470 in 0.9.0), so `ar::is_uri` never spares these
/// paths the normalization. Both spellings restore to the URL as authored.
pub(crate) fn remote_url(identifier: &str) -> Option<String> {
    for (single, double) in [
        ("http:/", "http://"),
        ("https:/", "https://"),
        ("omni:/", "omni://"),
        ("omniverse:/", "omniverse://"),
    ] {
        if let Some(rest) = identifier.strip_prefix(single) {
            return if rest.starts_with('/') {
                Some(identifier.to_string())
            } else {
                Some(format!("{double}{rest}"))
            };
        }
    }
    None
}

fn is_remote(identifier: &str) -> bool {
    remote_url(identifier).is_some()
}

/// `identifier` spelled relative to the root layer's directory, the key the
/// frontend's dependency map and URLModifier expect.
fn relative_key(identifier: &str, root_dir: &Path) -> String {
    // Cleaned before the diff: an identifier carries the Windows verbatim
    // prefix while the root does not, and `pathdiff` needs one spelling.
    let identifier = clean(identifier);
    let path = Path::new(&identifier);
    let relative = if path.is_absolute() {
        pathdiff::diff_paths(path, root_dir).unwrap_or_else(|| path.to_path_buf())
    } else {
        path.to_path_buf()
    };
    clean(&relative.to_string_lossy())
}

/// Strips Windows UNC prefixes and normalizes separators to `/`.
pub(crate) fn clean(path: &str) -> String {
    display_path(path).replace('\\', "/")
}

/// `path` without the verbatim prefix `canonicalize` adds on Windows, which no
/// other path in a scan carries: `pathdiff` needs one spelling for both sides.
fn without_verbatim(path: &Path) -> PathBuf {
    PathBuf::from(display_path(&path.to_string_lossy()))
}

/// `path` as the UI spells it: openusd layer identifiers and resolved paths
/// carry the verbatim prefix `canonicalize` adds on Windows, and the frontend
/// compares them with the path it asked for.
pub(crate) fn display_path(path: &str) -> String {
    // `\\?\UNC\server\share` is the verbatim spelling of `\\server\share`:
    // dropping only the verbatim prefix would name a `UNC` directory.
    for (verbatim, plain) in [
        (r"\\?\UNC\", r"\\"),
        (r"\\?\unc\", r"\\"),
        ("//?/UNC/", "//"),
        ("//?/unc/", "//"),
    ] {
        if let Some(rest) = path.strip_prefix(verbatim) {
            return format!("{plain}{rest}");
        }
    }
    for verbatim in [r"\\?\", "//?/"] {
        if let Some(rest) = path.strip_prefix(verbatim) {
            return rest.to_string();
        }
    }
    path.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fetcher::cached_path_for;
    use std::io::{Read, Write};

    // One-shot local HTTP server so remote-dependency handling is exercised
    // against the real ureq path without network access.
    fn spawn_http_server(response: &'static [u8]) -> u16 {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut conn, _)) = listener.accept() {
                let mut buf = [0u8; 1024];
                let _ = conn.read(&mut buf); // drain request head; ignore errors
                let _ = conn.write_all(response);
            }
        });
        port
    }

    fn write_usda(dir: &Path, name: &str, body: &str) -> PathBuf {
        let path = dir.join(name);
        fs::write(&path, body).unwrap();
        path
    }

    // The download cache persists across runs and is keyed by URL hash, and
    // these tests' URLs embed an ephemeral port. A stale entry from a previous
    // run that rebound the same port makes fetch_and_cache_url skip the HTTP
    // call entirely — that short-circuit was the original flake in the 404
    // test. Evicting each remote URL's entry keeps every run on the wire.
    fn evict_cached_download(url: &str) {
        let _ = fs::remove_file(cached_path_for(url, &get_usdbee_cache_dir()));
    }

    fn resolve_remote(scan: &mut DependencyScan) -> Result<(), String> {
        for url in scan
            .entries
            .iter()
            .filter(|e| is_remote(&e.key))
            .map(|e| e.key.clone())
        {
            evict_cached_download(&url);
        }
        resolve_remote_dependencies(scan, "")
    }

    fn scan(dir: &Path, name: &str) -> DependencyScan {
        scan_dependencies(&dir.join(name)).unwrap()
    }

    #[test]
    fn clean_strips_the_windows_unc_prefix_and_normalizes_separators() {
        assert_eq!(clean(r"\\?\C:\tex\a.png"), "C:/tex/a.png");
    }

    #[test]
    fn verbatim_unc_paths_keep_their_share() {
        // Dropping only the verbatim prefix would leave `UNC\srv\...`, which
        // names a directory called `UNC` instead of the share.
        assert_eq!(
            display_path(r"\\?\UNC\srv\share\a.png"),
            r"\\srv\share\a.png"
        );
        assert_eq!(clean(r"\\?\UNC\srv\share\a.png"), "//srv/share/a.png");
    }

    #[test]
    fn display_path_strips_a_plain_verbatim_prefix() {
        assert_eq!(display_path(r"\\?\C:\tex\a.png"), r"C:\tex\a.png");
        assert_eq!(display_path(r"C:\tex\a.png"), r"C:\tex\a.png");
    }

    #[test]
    fn detects_local_references_and_recurses() {
        let dir = tempfile::tempdir().unwrap();
        write_usda(
            dir.path(),
            "root.usda",
            "#usda 1.0\ndef \"R\" (references = @./a.usda@)\n{\n}\n",
        );
        write_usda(
            dir.path(),
            "a.usda",
            "#usda 1.0\ndef \"A\" (references = @./b.usda@)\n{\n}\n",
        );
        write_usda(dir.path(), "b.usda", "#usda 1.0\ndef \"B\"\n{\n}\n");

        let deps = scan(dir.path(), "root.usda");

        let a = deps
            .entries
            .iter()
            .find(|e| e.key == "a.usda")
            .expect("direct local reference must be detected");
        assert!(a.node.resolved, "a.usda exists and must be resolved");
        assert!(a.node.error_msg.is_none());

        let b = deps
            .entries
            .iter()
            .find(|e| e.key == "b.usda")
            .expect("scan must recurse into referenced files");
        assert!(b.node.resolved);
    }

    #[test]
    fn missing_local_reference_recorded_unresolved() {
        let dir = tempfile::tempdir().unwrap();
        write_usda(
            dir.path(),
            "root.usda",
            "#usda 1.0\ndef \"R\" (references = @./missing.usda@)\n{\n}\n",
        );

        let deps = scan(dir.path(), "root.usda");

        // A missing layer is reportable, not fatal: openusd records it as
        // unresolved and the scan still succeeds.
        assert_eq!(deps.entries.len(), 1, "entries: {:?}", deps.entries);
        let dep = &deps.entries[0];
        assert_eq!(dep.key, "missing.usda");
        assert!(!dep.node.resolved);
        assert!(dep.node.error_msg.is_some());
    }

    #[test]
    fn remote_fetch_leaves_local_entries_alone() {
        let port = spawn_http_server(
            b"HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\nusdbytes",
        );
        let dir = tempfile::tempdir().unwrap();
        let url = format!("http://127.0.0.1:{}/tex.png", port);
        write_usda(
            dir.path(),
            "root.usda",
            &format!(
                "#usda 1.0\ndef \"R\" (references = @./asset.usda@)\n{{\n    asset t = @{}@\n}}\n",
                url
            ),
        );
        write_usda(dir.path(), "asset.usda", "#usda 1.0\ndef \"A\"\n{\n}\n");

        let mut deps = scan(dir.path(), "root.usda");
        resolve_remote(&mut deps).unwrap();

        let local = deps
            .entries
            .iter()
            .find(|e| e.key == "asset.usda")
            .expect("local dep must stay in the scan");
        assert!(local.node.resolved);
        assert!(local.node.path.ends_with("asset.usda"));
        assert!(local.node.error_msg.is_none());
    }

    #[test]
    fn remote_fetch_failure_fails_the_scan() {
        let port = spawn_http_server(
            b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
        let dir = tempfile::tempdir().unwrap();
        write_usda(
            dir.path(),
            "root.usda",
            &format!(
                "#usda 1.0\ndef \"R\"\n{{\n    asset t = @http://127.0.0.1:{}/tex.png@\n}}\n",
                port
            ),
        );

        let mut deps = scan(dir.path(), "root.usda");
        let result = resolve_remote(&mut deps);

        let err = match result {
            Err(e) => e,
            Ok(_) => panic!("a failed dependency download must fail the whole load"),
        };
        assert!(
            err.contains("Failed to download"),
            "error must stay user-readable, got: {}",
            err
        );
    }

    #[test]
    fn remote_fetch_success_resolves_dependency() {
        let port = spawn_http_server(
            b"HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\nusdbytes",
        );
        let dir = tempfile::tempdir().unwrap();
        let url = format!("http://127.0.0.1:{}/tex.png", port);
        write_usda(
            dir.path(),
            "root.usda",
            &format!("#usda 1.0\ndef \"R\"\n{{\n    asset t = @{}@\n}}\n", url),
        );

        let mut deps = scan(dir.path(), "root.usda");
        let dep = deps
            .entries
            .iter()
            .find(|e| e.key == url)
            .expect("remote dep is keyed by its original URL");
        assert!(!dep.node.resolved, "not fetched until resolve_remote runs");

        resolve_remote(&mut deps).unwrap();

        let dep = deps
            .entries
            .iter()
            .find(|e| e.key == url)
            .expect("remote dep is keyed by its original URL");
        assert!(
            dep.node.resolved,
            "fetched dep must resolve to the cache file"
        );
        assert_eq!(dep.node.size_bytes, Some(8));
        assert!(dep.node.error_msg.is_none());
        assert!(!dep.node.path.starts_with("http"), "path is the cache file");
    }

    #[test]
    fn remote_dependency_count_over_cap_is_rejected() {
        assert_eq!(MAX_REMOTE_DEPENDENCIES, 32);
        let entries = (0..=32)
            .map(|i| {
                let url = format!("http://127.0.0.1:1/dep{}.png", i);
                DependencyEntry {
                    key: url.clone(),
                    node: UsdDependencyNode {
                        path: url,
                        resolved: false,
                        size_bytes: None,
                        fallback_color: None,
                        error_msg: None,
                    },
                }
            })
            .collect();
        let mut deps = DependencyScan {
            root: PathBuf::new(),
            entries,
            degraded: false,
        };

        let err = resolve_remote_dependencies(&mut deps, "")
            .expect_err("remote count above the cap must be refused before any fetch");
        assert!(
            err.contains("33") && err.contains("32"),
            "error must list the count 33 and the cap 32, got: {}",
            err
        );
    }

    // Regression for the original remote_fetch_failure flake: the download
    // cache persists across runs keyed by URL hash, and test URLs embed an
    // ephemeral port. A previous run that fetched the same port's URL left a
    // cache entry; a later run rebinding that port must still see the 404
    // fail instead of "succeeding" from the stale cache.
    #[test]
    fn stale_cache_entry_does_not_mask_a_failed_download() {
        let port = spawn_http_server(
            b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
        let url = format!("http://127.0.0.1:{}/tex.png", port);

        let cache_dir = get_usdbee_cache_dir();
        let stale = cached_path_for(&url, &cache_dir);
        fs::create_dir_all(stale.parent().unwrap()).unwrap();
        fs::write(&stale, b"stale bytes from a previous run").unwrap();

        let dir = tempfile::tempdir().unwrap();
        write_usda(
            dir.path(),
            "root.usda",
            &format!("#usda 1.0\ndef \"R\"\n{{\n    asset t = @{url}@\n}}\n"),
        );

        let mut deps = scan(dir.path(), "root.usda");
        let result = resolve_remote(&mut deps);

        let err = result.expect_err("the evicted stale entry must not mask the 404");
        assert!(err.contains("Failed to download"), "got: {err}");
    }
}
