// Tauri command adapters for the stage domain: each one delegates to the
// stage owner thread through its request channel.

use crate::audio::AudioSourceInfo;
use crate::cameras::CameraInfo;
use crate::lights::LightInfo;
use crate::materials::MaterialInfo;
use crate::stage::{
    request_animated_pose, request_animated_pose_batch, request_audio_sources, request_edit_target,
    request_export_layer_text, request_geometry_batch, request_geometry_data,
    request_import_layer_text, request_list_dirty_layers, request_list_stage_layers,
    request_list_variant_sets, request_material_batch, request_material_data, request_redo,
    request_save_layers, request_save_stage_as_usdz, request_scene_manifest,
    request_set_attribute_value, request_set_attribute_values, request_set_attribute_values_batch,
    request_set_edit_target, request_set_prim_metadata, request_set_prim_texture,
    request_set_variant_selection, request_stage_cameras, request_stage_details,
    request_stage_lights, request_stage_tree, request_time_codes, request_undo, request_undo_state,
};
use crate::stage::{
    AttributeWrite, EditTargetInfo, LayerInfo, LayerSaveRequest, PrimAttributeWrites, PrimNode,
    RenderNode, StageInfo, StageState, StageSummary, UndoState,
};
use crate::values::{PrimDetails, PrimVariantSets, ValuePayload};
use std::path::PathBuf;

#[tauri::command]
pub async fn get_stage_tree(
    stage_id: u64,
    state: tauri::State<'_, StageState>,
) -> Result<Vec<PrimNode>, String> {
    request_stage_tree(&state.sender(stage_id)?)
}

#[tauri::command]
pub async fn get_prim_details(
    stage_id: u64,
    path: String,
    time: Option<f64>,
    state: tauri::State<'_, StageState>,
) -> Result<PrimDetails, String> {
    request_stage_details(&state.sender(stage_id)?, &path, time)
}

#[tauri::command]
pub async fn list_variant_sets(
    stage_id: u64,
    state: tauri::State<'_, StageState>,
) -> Result<Vec<PrimVariantSets>, String> {
    request_list_variant_sets(&state.sender(stage_id)?)
}

#[tauri::command]
pub async fn get_scene_manifest(
    stage_id: u64,
    time: Option<f64>,
    state: tauri::State<'_, StageState>,
) -> Result<Vec<RenderNode>, String> {
    request_scene_manifest(&state.sender(stage_id)?, time)
}

#[tauri::command]
pub async fn get_audio_sources(
    stage_id: u64,
    state: tauri::State<'_, StageState>,
) -> Result<Vec<AudioSourceInfo>, String> {
    request_audio_sources(&state.sender(stage_id)?)
}

#[tauri::command]
pub async fn get_time_codes(
    stage_id: u64,
    state: tauri::State<'_, StageState>,
) -> Result<Vec<f64>, String> {
    request_time_codes(&state.sender(stage_id)?)
}

// The packed bytes travel as a raw `tauri::ipc::Response`, which Tauri v2
// delivers to the frontend `invoke` as an ArrayBuffer.
#[tauri::command]
pub async fn get_geometry_data(
    stage_id: u64,
    path: String,
    time: Option<f64>,
    state: tauri::State<'_, StageState>,
) -> Result<tauri::ipc::Response, String> {
    request_geometry_data(&state.sender(stage_id)?, &path, time).map(tauri::ipc::Response::new)
}

// Batched geometry (Phase 2.5 Task 3): one channel round trip for many
// paths (the batch itself is bounded by the caller, at 32-64 in the
// frontend); per-slot fail-soft, response framed by `frame_batch` over the
// raw `tauri::ipc::Response` like the per-path bytes. The per-path command
// is retained for step refetches/previews.
#[tauri::command]
pub async fn get_geometry_batch(
    stage_id: u64,
    paths: Vec<String>,
    time: Option<f64>,
    state: tauri::State<'_, StageState>,
) -> Result<tauri::ipc::Response, String> {
    request_geometry_batch(&state.sender(stage_id)?, &paths, time).map(tauri::ipc::Response::new)
}

// One invoke per playback pose: the delta manifest JSON plus the ordered
// `geometry_animated` path list and its geometry batch, framed by `frame_pose`
// into one raw response. Loads / structure rebuilds / `refreshAfterEdit` keep
// the two commands above.
#[tauri::command]
pub async fn get_animated_pose(
    stage_id: u64,
    time: Option<f64>,
    state: tauri::State<'_, StageState>,
) -> Result<tauri::ipc::Response, String> {
    request_animated_pose(&state.sender(stage_id)?, time).map(tauri::ipc::Response::new)
}

// Playback prefetch: K poses in one invoke instead of K invokes, each pose still
// its own owner turn (the owner serializes anyway) and each frame the exact
// bytes `get_animated_pose` returns for that time. Times outside the stage's
// authored code range are dropped rather than fetched (a pre-roll/loop-wrap
// time has no authored pose), so the frame count is the number of frames
// actually returned. Duplicate times are kept: deduping is the caller's call.
#[tauri::command]
pub async fn get_animated_pose_batch(
    stage_id: u64,
    times: Vec<f64>,
    state: tauri::State<'_, StageState>,
) -> Result<tauri::ipc::Response, String> {
    request_animated_pose_batch(&state.sender(stage_id)?, &times).map(tauri::ipc::Response::new)
}

// Material binding data for one prim (Task 3): the prim may be the mesh
// (its `material:binding` is resolved inside) or the material itself.
#[tauri::command]
pub async fn get_material_data(
    stage_id: u64,
    path: String,
    state: tauri::State<'_, StageState>,
) -> Result<MaterialInfo, String> {
    request_material_data(&state.sender(stage_id)?, &path)
}

// Every stage light (Round 2 F4): one read per load, no per-path variant.
#[tauri::command]
pub async fn get_stage_lights(
    stage_id: u64,
    state: tauri::State<'_, StageState>,
) -> Result<Vec<LightInfo>, String> {
    request_stage_lights(&state.sender(stage_id)?)
}

// Every stage camera (Round 2 F5): one read per load, no per-path variant.
#[tauri::command]
pub async fn get_stage_cameras(
    stage_id: u64,
    state: tauri::State<'_, StageState>,
) -> Result<Vec<CameraInfo>, String> {
    request_stage_cameras(&state.sender(stage_id)?)
}

// Batched material (Phase 2 Task 3): one channel round trip for many paths,
// per-slot fail-soft, framed by `frame_batch` over the raw
// `tauri::ipc::Response` like the geometry batch. Slots hold MaterialInfo
// JSON rather than a USDB frame, so the frontend decodes each slot with
// JSON.parse. The per-path command stays for single-prim refetches.
#[tauri::command]
pub async fn get_material_batch(
    stage_id: u64,
    paths: Vec<String>,
    state: tauri::State<'_, StageState>,
) -> Result<tauri::ipc::Response, String> {
    request_material_batch(&state.sender(stage_id)?, &paths).map(tauri::ipc::Response::new)
}

#[tauri::command]
pub async fn set_attribute_values(
    stage_id: u64,
    path: String,
    writes: Vec<AttributeWrite>,
    clear_names: Option<Vec<String>>,
    state: tauri::State<'_, StageState>,
) -> Result<(), String> {
    let clear_names = clear_names.unwrap_or_default();
    request_set_attribute_values(&state.sender(stage_id)?, &path, &writes, &clear_names)
}

#[tauri::command]
pub async fn set_attribute_values_batch(
    stage_id: u64,
    items: Vec<PrimAttributeWrites>,
    state: tauri::State<'_, StageState>,
) -> Result<(), String> {
    request_set_attribute_values_batch(&state.sender(stage_id)?, &items)
}

#[tauri::command]
pub async fn set_attribute_value(
    stage_id: u64,
    path: String,
    name: String,
    value: ValuePayload,
    time: Option<f64>,
    state: tauri::State<'_, StageState>,
) -> Result<(), String> {
    request_set_attribute_value(&state.sender(stage_id)?, &path, &name, &value, time)
}

#[tauri::command]
pub async fn set_prim_metadata(
    stage_id: u64,
    path: String,
    key: String,
    value: ValuePayload,
    state: tauri::State<'_, StageState>,
) -> Result<(), String> {
    request_set_prim_metadata(&state.sender(stage_id)?, &path, &key, &value)
}

#[tauri::command]
pub async fn set_variant_selection(
    stage_id: u64,
    path: String,
    variant_set: String,
    selection: Option<String>,
    state: tauri::State<'_, StageState>,
) -> Result<(), String> {
    request_set_variant_selection(
        &state.sender(stage_id)?,
        &path,
        &variant_set,
        selection.as_deref(),
    )
}

#[tauri::command]
pub async fn set_prim_texture(
    stage_id: u64,
    path: String,
    texture_path: Option<String>,
    state: tauri::State<'_, StageState>,
) -> Result<(), String> {
    request_set_prim_texture(&state.sender(stage_id)?, &path, texture_path.as_deref())
}

// Every open spawns a FRESH owner thread and mints the next stage id.
#[tauri::command]
pub async fn open_usd_path(
    path: String,
    state: tauri::State<'_, StageState>,
) -> Result<StageInfo, String> {
    state.open(&PathBuf::from(path), false, None, None)
}

#[tauri::command]
pub async fn close_stage(stage_id: u64, state: tauri::State<'_, StageState>) -> Result<(), String> {
    state.close_stage(stage_id)
}

#[tauri::command]
pub async fn list_stages(state: tauri::State<'_, StageState>) -> Result<Vec<StageSummary>, String> {
    state.list_stages()
}

#[tauri::command]
pub async fn get_edit_target(
    stage_id: u64,
    state: tauri::State<'_, StageState>,
) -> Result<EditTargetInfo, String> {
    request_edit_target(&state.sender(stage_id)?)
}

#[tauri::command]
pub async fn set_edit_target(
    stage_id: u64,
    identifier: Option<String>,
    state: tauri::State<'_, StageState>,
) -> Result<(), String> {
    request_set_edit_target(&state.sender(stage_id)?, identifier.as_deref())
}

#[tauri::command]
pub async fn list_dirty_layers(
    stage_id: u64,
    state: tauri::State<'_, StageState>,
) -> Result<Vec<LayerInfo>, String> {
    request_list_dirty_layers(&state.sender(stage_id)?)
}

#[tauri::command]
pub async fn save_layers(
    stage_id: u64,
    requests: Vec<LayerSaveRequest>,
    state: tauri::State<'_, StageState>,
) -> Result<(), String> {
    request_save_layers(&state.sender(stage_id)?, &requests)
}

#[tauri::command]
pub async fn save_stage_as_usdz(
    stage_id: u64,
    path: String,
    state: tauri::State<'_, StageState>,
) -> Result<(), String> {
    request_save_stage_as_usdz(&state.sender(stage_id)?, &path)
}

#[tauri::command]
pub async fn undo_stage_edit(
    stage_id: u64,
    state: tauri::State<'_, StageState>,
) -> Result<bool, String> {
    request_undo(&state.sender(stage_id)?)
}

#[tauri::command]
pub async fn redo_stage_edit(
    stage_id: u64,
    state: tauri::State<'_, StageState>,
) -> Result<bool, String> {
    request_redo(&state.sender(stage_id)?)
}

#[tauri::command]
pub async fn get_undo_state(
    stage_id: u64,
    state: tauri::State<'_, StageState>,
) -> Result<UndoState, String> {
    request_undo_state(&state.sender(stage_id)?)
}

#[tauri::command]
pub async fn export_layer_text(
    stage_id: u64,
    identifier: String,
    state: tauri::State<'_, StageState>,
) -> Result<String, String> {
    request_export_layer_text(&state.sender(stage_id)?, &identifier)
}

#[tauri::command]
pub async fn import_layer_text(
    stage_id: u64,
    identifier: String,
    text: String,
    state: tauri::State<'_, StageState>,
) -> Result<(), String> {
    request_import_layer_text(&state.sender(stage_id)?, &identifier, &text)
}

#[tauri::command]
pub async fn list_stage_layers(
    stage_id: u64,
    state: tauri::State<'_, StageState>,
) -> Result<Vec<LayerInfo>, String> {
    request_list_stage_layers(&state.sender(stage_id)?)
}
