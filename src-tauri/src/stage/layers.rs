use super::*;
use crate::fetcher::get_usdbee_cache_dir;
use crate::parser::display_path;
use crate::resolver::stage_resolver;
use openusd::sdf;
use openusd::usd::{EditTarget, InitialLoadSet, PrimPredicate, Stage, StageAuthoringError};
use openusd::vt;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// Whether two layer identifiers name one layer of this stage — the
/// spellings can differ (anchored, search-path, or symlinked forms of one
/// file), so both resolve through the stage's layer registry first.
pub(crate) fn same_layer(stage: &Stage, a: &str, b: &str) -> bool {
    match (stage.layer(a).ok().flatten(), stage.layer(b).ok().flatten()) {
        (Some(a), Some(b)) => a.identifier() == b.identifier(),
        _ => false,
    }
}

/// The stage's session layer identifier (USDBEE stages carry exactly one).
fn session_identifier(stage: &Stage) -> Option<String> {
    stage
        .session_layer()
        .map(|layer| layer.identifier().to_string())
}

/// The stage's own spelling of a layer identifier. Registry ids carry the
/// verbatim prefix `canonicalize` adds on Windows and the paths a command
/// derives do not, so the two are compared as paths with that prefix ignored
/// (separator spellings fold, name bytes do not).
fn canonical_layer_id(stage: &Stage, identifier: &str) -> Option<String> {
    let wanted = display_path(identifier);
    stage.layer_identifiers().into_iter().find(|id| {
        let id = display_path(id);
        Path::new(&id) == Path::new(&wanted)
    })
}

/// The same save requests, each identifier in the stage's own spelling, so
/// both the write and the dirty ledger see one id per layer.
pub(crate) fn canonical_layer_requests(
    stage: &Stage,
    requests: Vec<LayerSaveRequest>,
) -> Vec<LayerSaveRequest> {
    requests
        .into_iter()
        .map(|mut request| {
            if let Some(canonical) = canonical_layer_id(stage, &request.identifier) {
                request.identifier = canonical;
            }
            request
        })
        .collect()
}

pub(crate) fn edit_target_info(
    stage: &Stage,
    is_usdz_stage: bool,
) -> Result<EditTargetInfo, String> {
    let layer_identifier = stage.edit_target().layer_identifier().to_string();
    Ok(EditTargetInfo {
        is_session: session_identifier(stage).as_deref() == Some(layer_identifier.as_str()),
        layer_identifier: display_path(&layer_identifier),
        is_usdz_stage,
    })
}

/// Switch the edit target: `None` selects the session layer (Err when the
/// stage has none), `Some(identifier)` any layer of this stage — the same
/// validation `Stage::set_edit_target` applies (wrong-stage or unknown
/// layers are refused here, not at some later authoring call).
pub(crate) fn switch_edit_target(stage: &Stage, identifier: Option<&str>) -> Result<(), String> {
    let target = match identifier {
        Some(id) => {
            EditTarget::for_layer(canonical_layer_id(stage, id).unwrap_or_else(|| id.to_string()))
        }
        None => stage
            .edit_target_session()
            .ok_or_else(|| "no session layer available as an edit target".to_string())?,
    };
    stage.set_edit_target(target).map_err(|e| {
        format!(
            "cannot switch the edit target to {}: {}",
            identifier.unwrap_or("the session layer"),
            e
        )
    })
}

/// Dirty layers in stack order (session, root, sublayers), then any dirty
/// target outside the local stack (a referenced layer the target switched
/// into). `dirty` is the owner-side truth of what mutations touched.
pub(crate) fn dirty_layers_info(stage: &Stage, dirty: &[String]) -> Result<Vec<LayerInfo>, String> {
    let session = session_identifier(stage);
    let stack = stage.layer_stack();
    let mut ordered: Vec<&String> = stack.iter().filter(|id| dirty.contains(id)).collect();
    for id in dirty {
        if !stack.contains(id) {
            ordered.push(id);
        }
    }
    Ok(ordered
        .into_iter()
        .filter_map(|id| {
            let layer = stage.layer(id).ok().flatten();
            if layer.is_none() {
                log::warn!("dirty layer {} is no longer in the stage", id);
            }
            layer.map(|layer| LayerInfo {
                identifier: display_path(id),
                original_path: layer.resolved_path().map(display_path),
                is_session: Some(id.as_str()) == session.as_deref(),
            })
        })
        .collect())
}

/// The file extensions `save_layers` writes (mirrors `Layer::export`, which
/// picks the writer by extension; usdz is deliberately absent — see the
/// is_usdz_stage refusal below).
const SAVEABLE_EXTENSIONS: &[&str] = &["usda", "usdc", "usd"];

/// Every loaded composed layer (session, root stack, referenced/payload
/// layers), dirty or not — the text and edit-target selectors.
pub(crate) fn stage_layers_info(stage: &Stage) -> Result<Vec<LayerInfo>, String> {
    let session = session_identifier(stage);
    Ok(stage
        .layer_identifiers()
        .into_iter()
        .map(|identifier| LayerInfo {
            is_session: Some(identifier.as_str()) == session.as_deref(),
            original_path: stage
                .layer(&identifier)
                .ok()
                .flatten()
                .and_then(|layer| layer.resolved_path().map(display_path)),
            identifier: display_path(&identifier),
        })
        .collect())
}

/// The usda text of one stage layer. `export_to_string` always writes usda
/// text regardless of the layer's file format, and never touches the layer's
/// file.
pub(crate) fn export_layer_text_impl(stage: &Stage, identifier: &str) -> Result<String, String> {
    let layer = stage
        .layer(&canonical_layer_id(stage, identifier).unwrap_or_else(|| identifier.to_string()))
        .ok()
        .flatten()
        .ok_or_else(|| format!("layer not found in the stage: {}", identifier))?;
    layer
        .export_to_string()
        .map_err(|e| format!("failed to export {}: {}", identifier, e))
}

/// Replace one stage layer's in-memory content with parsed usda text and
/// return the layer's canonical identifier (the request spelling may be a
/// real-path alias, but the dirty/undo bookkeeping needs the canonical id).
/// The text parses FIRST into a throwaway anonymous layer — a malformed text
/// fails before anything in the stage moves — then the parsed content swaps
/// into the target layer as one atomic `batch_edit` transaction, which also
/// recomposes the stage and feeds the undo/redo recorders. No file is ever
/// written: the layer's identifier and its file stay untouched; the owner's
/// dirty bookkeeping is what marks the layer unsaved.
pub(crate) fn import_layer_text_impl(
    stage: &Stage,
    identifier: &str,
    text: &str,
) -> Result<String, String> {
    let canonical = stage
        .layer(&canonical_layer_id(stage, identifier).unwrap_or_else(|| identifier.to_string()))
        .ok()
        .flatten()
        .map(|layer| layer.identifier().to_string())
        .ok_or_else(|| format!("layer not found in the stage: {}", identifier))?;
    let parsed = sdf::Layer::from_bytes("usdbee-import", text.as_bytes().to_vec())
        .map_err(|e| format!("failed to import into {}: {}", canonical, e))?;
    stage
        .batch_edit(&[canonical.as_str()], |edits| {
            let Some(edit) = edits.first_mut() else {
                return Ok(());
            };
            replace_layer_content(edit.data_mut(), parsed.data())
                .map_err(StageAuthoringError::Layer)
        })
        .map_err(|e| format!("failed to import into {}: {}", canonical, e))?;
    Ok(canonical)
}

/// Make `dst` an exact copy of `src` at the raw spec level: erase every
/// spec the destination holds (the pseudo-root keeps its spec, its fields
/// go), then recreate every spec and field the parsed source reports. The
/// end state mirrors the parsed layer — namespace lists and layer metadata
/// included — so no per-spec merge logic is needed.
fn replace_layer_content(
    dst: &mut dyn sdf::AbstractData,
    src: &dyn sdf::AbstractData,
) -> Result<(), sdf::AuthoringError> {
    let root = sdf::Path::abs_root();
    for path in dst.spec_paths() {
        if path == root {
            for field in dst.list_fields(&path).unwrap_or_default() {
                dst.erase_field(&path, &field);
            }
        } else {
            dst.erase_spec(&path);
        }
    }
    for path in src.spec_paths() {
        let spec_type = src
            .spec_type(&path)
            .ok_or_else(|| sdf::DataError::MissingSpec { path: path.clone() })?;
        dst.create_spec(path.clone(), spec_type);
        for field in src.list_fields(&path).unwrap_or_default() {
            let value = src.field(&path, &field)?;
            dst.set_field(&path, &field, value.into_owned());
        }
    }
    Ok(())
}

/// Normalize one file's identity for collision checks. Existing paths
/// canonicalize through symlinks; a new destination resolves its existing
/// parent and normalizes any `..` components before the filename is added.
fn file_identity(path: &Path) -> Result<PathBuf, String> {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| format!("failed to resolve the current directory: {}", e))?
            .join(path)
    };
    match absolute.canonicalize() {
        Ok(identity) => Ok(identity),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let parent = absolute
                .parent()
                .ok_or_else(|| format!("destination has no parent: {}", absolute.display()))?;
            let name = absolute
                .file_name()
                .ok_or_else(|| format!("destination has no filename: {}", absolute.display()))?;
            parent
                .canonicalize()
                .map(|parent| parent.join(name))
                .map_err(|e| {
                    format!(
                        "failed to resolve destination parent {}: {}",
                        parent.display(),
                        e
                    )
                })
        }
        Err(error) => Err(format!(
            "failed to resolve destination {}: {}",
            absolute.display(),
            error
        )),
    }
}

/// Unique sibling temp path for an export: `.{stem}.tmp.{pid}.{seq}.{ext}`
/// keeps the extension last so `Layer::export` picks the same writer.
fn export_temp_path(dest: &Path) -> PathBuf {
    static EXPORT_TEMP_SEQ: AtomicU64 = AtomicU64::new(0);
    let stem = dest
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("layer");
    let extension = dest
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or_default();
    let sequence = EXPORT_TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let name = if extension.is_empty() {
        format!(".{}.tmp.{}.{}", stem, std::process::id(), sequence)
    } else {
        format!(
            ".{}.tmp.{}.{}.{}",
            stem,
            std::process::id(),
            sequence,
            extension
        )
    };
    dest.parent().unwrap_or_else(|| Path::new("")).join(name)
}

/// Export `layer` to a unique sibling temp file, then rename it onto `dest`
/// so an existing destination either stays untouched or is replaced whole.
fn export_via_temp(layer: &sdf::Layer, dest: &str) -> Result<(), String> {
    let temp = export_temp_path(Path::new(dest));
    let temp_text = temp.to_string_lossy();
    if let Err(error) = layer.export(&temp_text) {
        let _ = fs::remove_file(&temp);
        return Err(error.to_string());
    }
    if let Err(error) = fs::rename(&temp, dest) {
        let _ = fs::remove_file(&temp);
        return Err(format!(
            "failed to move '{}' into place: {}",
            temp_text, error
        ));
    }
    Ok(())
}

/// The files the stage composes from, as `(layer identifier, normalized
/// identity)` pairs, so a destination colliding with any of them can be
/// refused before it is written.
fn composed_file_identities(stage: &Stage) -> Result<Vec<(String, PathBuf)>, String> {
    let mut composed = Vec::new();
    for identifier in stage.layer_identifiers() {
        if let Some(path) = stage
            .layer(&identifier)
            .ok()
            .flatten()
            .and_then(|layer| layer.resolved_path().map(str::to_string))
        {
            let path = Path::new(&path);
            let file = if path.exists() {
                path.to_path_buf()
            } else {
                openusd::ar::split_package_relative_path_outer(&path.to_string_lossy())
                    .map(|(package, _)| PathBuf::from(package))
                    .unwrap_or_else(|| path.to_path_buf())
            };
            composed.push((identifier, file_identity(&file)?));
        }
    }
    Ok(composed)
}

/// Write the requested layers to disk via `Layer::export` — a copy: the
/// layer's identifier is unchanged, so composition and caches are
/// untouched. Rules: usdz-opened stages refuse entirely; extensions are
/// whitelisted; session layers only ever save to a NEW `.usda` path, never
/// over any file the stage composes from. Every request is validated
/// before any file is written (all-or-nothing). `on_saved` fires for each
/// layer whose file landed, so a later failure keeps earlier saves clean.
pub(crate) fn save_requested_layers(
    stage: &Stage,
    is_usdz_stage: bool,
    requests: &[LayerSaveRequest],
    on_saved: &mut dyn FnMut(&str),
) -> Result<(), String> {
    if is_usdz_stage {
        return Err(
            "cannot save layers of a stage opened from a .usdz package; use Save As usdz instead"
                .to_string(),
        );
    }
    if requests.is_empty() {
        return Err("no layers to save".to_string());
    }
    let session = session_identifier(stage);
    let composed_files = composed_file_identities(stage)?;
    // Validate every request before writing any file: a batch with one bad
    // request must leave every file and the dirty state untouched (the
    // caller clears dirty ids only on a fully successful save).
    let mut validated = Vec::with_capacity(requests.len());
    let mut destinations = HashSet::with_capacity(requests.len());
    for request in requests {
        let layer = stage
            .layer(&request.identifier)
            .ok()
            .flatten()
            .ok_or_else(|| format!("layer not found in the stage: {}", request.identifier))?;
        let extension = Path::new(&request.path)
            .extension()
            .and_then(|extension| extension.to_str())
            .map(str::to_lowercase)
            .unwrap_or_default();
        if !SAVEABLE_EXTENSIONS.contains(&extension.as_str()) {
            return Err(format!(
                "cannot save {} to '{}': only .usda, .usdc and .usd files are writable",
                request.identifier, request.path
            ));
        }
        let is_session = Some(request.identifier.as_str()) == session.as_deref();
        if is_session && extension != "usda" {
            return Err(format!(
                "the session layer {} only saves as a new .usda file",
                request.identifier
            ));
        }
        let destination = file_identity(Path::new(&request.path))?;
        if !destinations.insert(destination.clone()) {
            return Err(format!(
                "multiple save requests share the destination '{}'; choose a distinct path for each layer",
                request.path
            ));
        }
        if let Some((colliding, _)) = composed_files.iter().find(|(identifier, identity)| {
            *identity == destination
                && (is_session || !same_layer(stage, &request.identifier, identifier))
        }) {
            return Err(if is_session {
                format!(
                    "refusing to save the session layer over {}; session layers save to a new .usda path",
                    colliding
                )
            } else {
                format!(
                    "refusing to save {} over the composed layer {}; choose a different destination",
                    request.identifier, colliding
                )
            });
        }
        let dest = Path::new(&request.path);
        if std::fs::metadata(dest)
            .map(|m| m.permissions().readonly())
            .unwrap_or(false)
        {
            return Err(format!(
                "cannot save read-only layer file: {}",
                dest.display()
            ));
        }
        validated.push((layer, request));
    }
    for (layer, request) in validated {
        let fail = |e: String| {
            format!(
                "failed to save {} to '{}': {}",
                request.identifier, request.path, e
            )
        };
        let borrowed = layer.try_borrow().map_err(|e| fail(e.to_string()))?;
        export_via_temp(&borrowed, &request.path).map_err(fail)?;
        on_saved(&request.identifier);
    }
    Ok(())
}

fn write_usdz_package(stage: &Stage, asset_path: &str, destination: &str) -> Result<(), String> {
    let skipped = openusd::usd_utils::create_usdz_package(
        stage,
        openusd::usd_utils::Root::Path(asset_path),
        destination,
        Some("scene.usda"),
    )
    .map_err(|e| format!("failed to save the stage as '{}': {}", destination, e))?;
    if !skipped.is_empty() {
        log::warn!("usdz export left unresolved layers out: {:?}", skipped);
    }
    Ok(())
}

/// Save As usdz through the crate's dependency-aware packager. The first
/// package preserves the original stage's unsaved layers, clips and assets.
/// A second package composes an exported in-memory session snapshot over it.
pub(crate) fn export_stage_as_usdz(
    stage: &Stage,
    source_usdz: Option<&Path>,
    path: &str,
) -> Result<(), String> {
    let extension = Path::new(path)
        .extension()
        .and_then(|extension| extension.to_str())
        .map(str::to_lowercase)
        .unwrap_or_default();
    if extension != "usdz" {
        return Err(format!(
            "cannot save the stage as '{}': only .usdz destinations are writable",
            path
        ));
    }
    let destination = file_identity(Path::new(path))?;
    if let Some(source) = source_usdz {
        if file_identity(source)? == destination {
            return Err(format!(
                "refusing to overwrite the original archive '{}'; choose a new .usdz path",
                source.display()
            ));
        }
    }
    if let Some((colliding, _)) = composed_file_identities(stage)?
        .into_iter()
        .find(|(_, identity)| *identity == destination)
    {
        return Err(format!(
            "refusing to save the stage over the composed file {}; choose a different destination",
            colliding
        ));
    }

    let original_root = stage.root_layer().identifier().to_string();
    if !stage.has_session_layer() {
        return write_usdz_package(stage, &original_root, path);
    }
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let dir = get_usdbee_cache_dir().join("usdz-export");
    fs::create_dir_all(&dir)
        .map_err(|e| format!("failed to create export dir {}: {}", dir.display(), e))?;
    let stem = format!(
        "package-{}-{}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    );
    let intermediate_path = dir.join(format!("{}-base.usdz", stem));
    let session_path = dir.join(format!("{}-session.usda", stem));
    let root_path = dir.join(format!("{}-root.usda", stem));
    let intermediate = intermediate_path.to_string_lossy().to_string();
    let session_snapshot = session_path.to_string_lossy().to_string();
    let package_root_path = root_path.to_string_lossy().to_string();

    let result = (|| {
        write_usdz_package(stage, &original_root, &intermediate)?;
        let session = stage
            .session_layer()
            .ok_or_else(|| "session layer disappeared during usdz export".to_string())?;
        session
            .export(&session_snapshot)
            .map_err(|e| format!("failed to export the session layer: {}", e))?;
        drop(session);

        let mut package_root = sdf::Layer::new_anonymous("usdbee-package-root");
        package_root
            .edit(|layer| {
                layer.data_mut().set_field(
                    &sdf::Path::abs_root(),
                    "subLayers",
                    vt::Value::StringVec(vec![
                        session_snapshot.clone(),
                        format!("{}[scene.usda]", intermediate),
                    ]),
                );
                Ok(())
            })
            .map_err(|e| format!("failed to prepare the stage for '{}': {}", path, e))?;
        package_root
            .export(&package_root_path)
            .map_err(|e| format!("failed to prepare the stage for '{}': {}", path, e))?;

        let resolver = stage_resolver();
        let package_stage = Stage::builder()
            .schema_registry(openusd_schemas::schema_registry())
            .resolver(resolver)
            .load(InitialLoadSet::LoadAll)
            .open(&package_root_path)
            .map_err(|e| format!("failed to compose the stage for '{}': {}", path, e))?;
        package_stage
            .traverse(PrimPredicate::ALL, |_| {})
            .map_err(|e| format!("failed to compose the stage for '{}': {}", path, e))?;
        write_usdz_package(&package_stage, &package_root_path, path)
    })();
    let _ = fs::remove_file(&intermediate_path);
    let _ = fs::remove_file(&session_path);
    let _ = fs::remove_file(&root_path);
    result
}

#[cfg(test)]
mod export_temp_path_tests {
    use super::export_temp_path;
    use std::path::Path;

    #[test]
    fn export_temp_paths_are_unique() {
        let dest = Path::new("/tmp/export/scene.usdc");
        let first = export_temp_path(dest);
        let second = export_temp_path(dest);

        assert_ne!(first, second, "each export must use its own temp path");
        assert_eq!(first.parent(), dest.parent());
        let first_name = first.file_name().unwrap().to_str().unwrap();
        assert!(first_name.starts_with(".scene.tmp."));
        assert!(first_name.ends_with(".usdc"), "extension must stay last");
        assert!(first_name.contains(&std::process::id().to_string()));
    }
}
