use super::wire::frame_poses;
use super::*;
use crate::audio::AudioSourceInfo;
use crate::cameras::CameraInfo;
use crate::lights::LightInfo;
use crate::materials::MaterialInfo;
use crate::values::{PrimDetails, PrimVariantSets, ValuePayload};
use std::sync::mpsc;

pub fn request_stage_tree(sender: &mpsc::Sender<StageRequest>) -> Result<Vec<PrimNode>, String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::GetTree { reply })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

pub fn request_stage_details(
    sender: &mpsc::Sender<StageRequest>,
    path: &str,
    time: Option<f64>,
) -> Result<PrimDetails, String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::GetDetails {
            path: path.to_string(),
            time,
            reply,
        })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

pub fn request_list_variant_sets(
    sender: &mpsc::Sender<StageRequest>,
) -> Result<Vec<PrimVariantSets>, String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::ListVariantSets { reply })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

pub fn request_scene_manifest(
    sender: &mpsc::Sender<StageRequest>,
    time: Option<f64>,
) -> Result<Vec<RenderNode>, String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::GetManifest { time, reply })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

pub fn request_audio_sources(
    sender: &mpsc::Sender<StageRequest>,
) -> Result<Vec<AudioSourceInfo>, String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::GetAudioSources { reply })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

// Owner-thread entry for the delta manifest. Kept as the two-command
// reference the pose-equivalence test and the profile probes drive; playback
// itself merged into `get_animated_pose`, so no IPC command wraps this.
pub fn request_animated_manifest(
    sender: &mpsc::Sender<StageRequest>,
    time: Option<f64>,
) -> Result<Vec<RenderNode>, String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::GetAnimatedManifest { time, reply })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

pub fn request_time_codes(sender: &mpsc::Sender<StageRequest>) -> Result<Vec<f64>, String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::GetTimeCodes { reply })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

/// Turn the idle-gap warmup on or off for one stage (dev/test hook: the app
/// never calls it). Off also drops what it warmed, so a measurement starts
/// from the caches it owns; on lets the next idle gap queue the code list.
pub fn request_set_warmup_enabled(
    sender: &mpsc::Sender<StageRequest>,
    enabled: bool,
) -> Result<(), String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::SetWarmupEnabled { enabled, reply })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

/// Warmup progress for one stage: `(codes pre-evaluated, codes queued)` since
/// the last invalidation. `(0, 0)` means nothing is queued yet, which is also
/// what an edit or a fresh open leaves behind.
pub fn request_warmup_progress(
    sender: &mpsc::Sender<StageRequest>,
) -> Result<(usize, usize), String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::GetWarmupProgress { reply })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

pub fn request_geometry_data(
    sender: &mpsc::Sender<StageRequest>,
    path: &str,
    time: Option<f64>,
) -> Result<Vec<u8>, String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::GetGeometry {
            path: path.to_string(),
            time,
            reply,
        })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

pub fn request_geometry_batch(
    sender: &mpsc::Sender<StageRequest>,
    paths: &[String],
    time: Option<f64>,
) -> Result<Vec<u8>, String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::GetGeometryBatch {
            paths: paths.to_vec(),
            time,
            reply,
        })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

pub fn request_animated_pose(
    sender: &mpsc::Sender<StageRequest>,
    time: Option<f64>,
) -> Result<Vec<u8>, String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::GetAnimatedPose { time, reply })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

pub fn request_animated_pose_batch(
    sender: &mpsc::Sender<StageRequest>,
    times: &[f64],
) -> Result<Vec<u8>, String> {
    if times.is_empty() {
        return Ok(frame_poses(Vec::new()));
    }
    // The authored codes are the same list the frontend prefetches from; a
    // stage with no sampled attribute has no range, so every time is kept.
    let codes = request_time_codes(sender)?;
    let (first, last) = match (codes.first(), codes.last()) {
        (Some(first), Some(last)) => (*first, *last),
        _ => (f64::NEG_INFINITY, f64::INFINITY),
    };
    let mut frames = Vec::with_capacity(times.len());
    for &time in times {
        if (first..=last).contains(&time) {
            frames.push(request_animated_pose(sender, Some(time))?);
        }
    }
    Ok(frame_poses(frames))
}

pub fn request_stage_lights(sender: &mpsc::Sender<StageRequest>) -> Result<Vec<LightInfo>, String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::GetLights { reply })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

pub fn request_stage_cameras(
    sender: &mpsc::Sender<StageRequest>,
) -> Result<Vec<CameraInfo>, String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::GetCameras { reply })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

pub fn request_material_data(
    sender: &mpsc::Sender<StageRequest>,
    path: &str,
) -> Result<MaterialInfo, String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::GetMaterial {
            path: path.to_string(),
            reply,
        })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

pub fn request_material_batch(
    sender: &mpsc::Sender<StageRequest>,
    paths: &[String],
) -> Result<Vec<u8>, String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::GetMaterialBatch {
            paths: paths.to_vec(),
            reply,
        })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

pub fn request_set_attribute_values(
    sender: &mpsc::Sender<StageRequest>,
    path: &str,
    writes: &[AttributeWrite],
    clear_names: &[String],
) -> Result<(), String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::SetValues {
            path: path.to_string(),
            writes: writes.to_vec(),
            clear_names: clear_names.to_vec(),
            reply,
        })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

pub fn request_set_attribute_values_batch(
    sender: &mpsc::Sender<StageRequest>,
    items: &[PrimAttributeWrites],
) -> Result<(), String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::SetValuesBatch {
            items: items.to_vec(),
            reply,
        })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

pub fn request_set_attribute_value(
    sender: &mpsc::Sender<StageRequest>,
    path: &str,
    name: &str,
    value: &ValuePayload,
    time: Option<f64>,
) -> Result<(), String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::SetValue {
            path: path.to_string(),
            name: name.to_string(),
            value: value.clone(),
            time,
            reply,
        })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

pub fn request_set_prim_metadata(
    sender: &mpsc::Sender<StageRequest>,
    path: &str,
    key: &str,
    value: &ValuePayload,
) -> Result<(), String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::SetMetadata {
            path: path.to_string(),
            key: key.to_string(),
            value: value.clone(),
            reply,
        })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

pub fn request_set_variant_selection(
    sender: &mpsc::Sender<StageRequest>,
    path: &str,
    variant_set: &str,
    selection: Option<&str>,
) -> Result<(), String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::SetVariantSelection {
            path: path.to_string(),
            variant_set: variant_set.to_string(),
            selection: selection.map(str::to_string),
            reply,
        })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

pub fn request_set_prim_texture(
    sender: &mpsc::Sender<StageRequest>,
    path: &str,
    texture_path: Option<&str>,
) -> Result<(), String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::SetPrimTexture {
            path: path.to_string(),
            texture: texture_path.map(str::to_string),
            reply,
        })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

pub fn request_edit_target(sender: &mpsc::Sender<StageRequest>) -> Result<EditTargetInfo, String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::GetEditTarget { reply })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

pub fn request_set_edit_target(
    sender: &mpsc::Sender<StageRequest>,
    identifier: Option<&str>,
) -> Result<(), String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::SetEditTarget {
            identifier: identifier.map(str::to_string),
            reply,
        })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

pub fn request_list_dirty_layers(
    sender: &mpsc::Sender<StageRequest>,
) -> Result<Vec<LayerInfo>, String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::ListDirtyLayers { reply })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

pub fn request_save_layers(
    sender: &mpsc::Sender<StageRequest>,
    requests: &[LayerSaveRequest],
) -> Result<(), String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::SaveLayers {
            requests: requests.to_vec(),
            reply,
        })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

/// Save As usdz: repack the composed stage into a NEW `.usdz` archive. The
/// owner arm composes (session edits included) and writes a fresh package;
/// the original archive and the open stage are untouched.
pub fn request_save_stage_as_usdz(
    sender: &mpsc::Sender<StageRequest>,
    path: &str,
) -> Result<(), String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::SaveStageAsUsdz {
            path: path.to_string(),
            reply,
        })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

/// Revert the most recent mutation. `Ok(false)` = nothing to undo.
pub fn request_undo(sender: &mpsc::Sender<StageRequest>) -> Result<bool, String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::Undo { reply })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

/// Re-apply the newest undone mutation. `Ok(false)` = nothing to redo.
pub fn request_redo(sender: &mpsc::Sender<StageRequest>) -> Result<bool, String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::Redo { reply })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

/// Whether an undo/redo is available (`UndoState { can_undo, can_redo }`).
pub fn request_undo_state(sender: &mpsc::Sender<StageRequest>) -> Result<UndoState, String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::GetUndoState { reply })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

/// The usda text of one stage layer (a pure read — never a file write).
pub fn request_export_layer_text(
    sender: &mpsc::Sender<StageRequest>,
    identifier: &str,
) -> Result<String, String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::ExportLayerText {
            identifier: identifier.to_string(),
            reply,
        })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

/// Replace a stage layer's in-memory content with parsed usda text. A
/// malformed text leaves the stage untouched; a valid one never writes the
/// layer's file (saving stays the only disk-writing flow).
pub fn request_import_layer_text(
    sender: &mpsc::Sender<StageRequest>,
    identifier: &str,
    text: &str,
) -> Result<(), String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::ImportLayerText {
            identifier: identifier.to_string(),
            text: text.to_string(),
            reply,
        })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}

/// Every layer of the stage (session, root, sublayers), dirty or not.
pub fn request_list_stage_layers(
    sender: &mpsc::Sender<StageRequest>,
) -> Result<Vec<LayerInfo>, String> {
    let (reply, response) = mpsc::channel();
    sender
        .send(StageRequest::ListStageLayers { reply })
        .map_err(|_| "stage service unavailable".to_string())?;
    response
        .recv()
        .map_err(|_| "stage service unavailable".to_string())?
}
