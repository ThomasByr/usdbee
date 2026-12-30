// Tauri command gateway: one typed pass-through per invoked backend command.
// Nothing here transforms args, results or errors.
import { invoke } from "@tauri-apps/api/core";
import type {
  AttributeWritePayload,
  AudioSourceInfo,
  CameraInfo,
  EditTargetInfo,
  LayerInfo,
  LayerSaveRequest,
  LightInfo,
  MaterialInfo,
  PrimAttributeWritesPayload,
  PrimDetails,
  PrimNode,
  PrimVariantSets,
  RenderNode,
  StageInfo,
  StageSummary,
  UndoState,
  ValuePayload,
} from "#lib/stage/types.js";

// Stage
export const closeStage = (stageId: number) => invoke<void>("close_stage", { stageId });
export const openUsdPath = (path: string) => invoke<StageInfo>("open_usd_path", { path });
export const openUsdFilePath = (path: string) => invoke<StageInfo>("open_usd_file_path", { path });
export const listStages = () => invoke<StageSummary[]>("list_stages");
export const getStageTree = (stageId: number) => invoke<PrimNode[]>("get_stage_tree", { stageId });
export const getPrimDetails = (stageId: number, path: string, time: number | null) =>
  invoke<PrimDetails>("get_prim_details", { stageId, path, time });
export const listVariantSets = (stageId: number) =>
  invoke<PrimVariantSets[]>("list_variant_sets", { stageId });
export const getSceneManifest = (stageId: number, time: number) =>
  invoke<RenderNode[]>("get_scene_manifest", { stageId, time });
export const getAudioSources = (stageId: number) =>
  invoke<AudioSourceInfo[]>("get_audio_sources", { stageId });
export const getStageLights = (stageId: number) => invoke<LightInfo[]>("get_stage_lights", { stageId });
export const getStageCameras = (stageId: number) => invoke<CameraInfo[]>("get_stage_cameras", { stageId });
export const getMaterialData = (stageId: number, path: string) =>
  invoke<MaterialInfo>("get_material_data", { stageId, path });
export const getTimeCodes = (stageId: number) => invoke<number[]>("get_time_codes", { stageId });

// Binary payloads (Rust returns tauri::ipc::Response)
export const getExrTexture = (path: string, maxSize: number) =>
  invoke<ArrayBuffer>("get_exr_texture", { path, maxSize });
export const getGeometryData = (stageId: number, path: string, time: number | null) =>
  invoke<ArrayBuffer>("get_geometry_data", { stageId, path, time });
export const getGeometryBatch = (stageId: number, paths: string[], time: number | null) =>
  invoke<ArrayBuffer>("get_geometry_batch", { stageId, paths, time });
export const getAnimatedPose = (stageId: number, time: number) =>
  invoke<ArrayBuffer>("get_animated_pose", { stageId, time });
export const getAnimatedPoseBatch = (stageId: number, times: number[]) =>
  invoke<ArrayBuffer>("get_animated_pose_batch", { stageId, times });
export const getMaterialBatch = (stageId: number, paths: string[]) =>
  invoke<ArrayBuffer>("get_material_batch", { stageId, paths });

// Edit and layers
export const getEditTarget = (stageId: number) => invoke<EditTargetInfo>("get_edit_target", { stageId });
export const setEditTarget = (stageId: number, identifier: string | null) =>
  invoke<void>("set_edit_target", { stageId, identifier });
export const listDirtyLayers = (stageId: number) => invoke<LayerInfo[]>("list_dirty_layers", { stageId });
export const getUndoState = (stageId: number) => invoke<UndoState>("get_undo_state", { stageId });
export const undoStageEdit = (stageId: number) => invoke<void>("undo_stage_edit", { stageId });
export const redoStageEdit = (stageId: number) => invoke<void>("redo_stage_edit", { stageId });
export const saveLayers = (stageId: number, requests: LayerSaveRequest[]) =>
  invoke<void>("save_layers", { stageId, requests });
export const saveStageAsUsdz = (stageId: number, path: string) =>
  invoke<void>("save_stage_as_usdz", { stageId, path });
export const setAttributeValue = (
  stageId: number,
  path: string,
  name: string,
  value: ValuePayload,
  time: number | null,
) => invoke<void>("set_attribute_value", { stageId, path, name, value, time });
export const setAttributeValues = (
  stageId: number,
  path: string,
  writes: AttributeWritePayload[],
  clearNames: string[] = [],
) => invoke<void>("set_attribute_values", { stageId, path, writes, clearNames });
export const setAttributeValuesBatch = (stageId: number, items: PrimAttributeWritesPayload[]) =>
  invoke<void>("set_attribute_values_batch", { stageId, items });
export const setPrimMetadata = (stageId: number, path: string, key: string, value: ValuePayload) =>
  invoke<void>("set_prim_metadata", { stageId, path, key, value });
export const setVariantSelection = (
  stageId: number,
  path: string,
  variantSet: string,
  selection: string | null,
) => invoke<void>("set_variant_selection", { stageId, path, variantSet, selection });
export const setPrimTexture = (stageId: number, path: string, texturePath: string | null) =>
  invoke<void>("set_prim_texture", { stageId, path, texturePath });
export const listStageLayers = (stageId: number) => invoke<LayerInfo[]>("list_stage_layers", { stageId });
export const exportLayerText = (stageId: number, identifier: string) =>
  invoke<string>("export_layer_text", { stageId, identifier });
export const importLayerText = (stageId: number, identifier: string, text: string) =>
  invoke<void>("import_layer_text", { stageId, identifier, text });

// Open and export
export const suggestDirEntries = (prefix: string) =>
  invoke<{ entries: { name: string; is_dir: boolean }[] }>("suggest_dir_entries", { prefix });
export const triggerOpenUsdDialog = () => invoke<void>("trigger_open_usd_dialog");
export const saveExportFile = (path: string, bytes: Uint8Array) =>
  invoke<void>("save_export_file", bytes, {
    headers: { "x-usdbee-path": encodeURIComponent(path) },
  });
export const videoEncodeStart = (width: number, height: number, fps: number, quality: number) =>
  invoke<number>("video_encode_start", { width, height, fps, quality });
export const videoEncodeFrame = (bytes: Uint8Array, sessionId: number) =>
  invoke<void>("video_encode_frame", bytes, {
    headers: { "x-usdbee-session": String(sessionId) },
  });
export const videoEncodeAudio = (body: Uint8Array, sessionId: number, audioConfig?: string) => {
  const headers: Record<string, string> = { "x-usdbee-session": String(sessionId) };
  if (audioConfig !== undefined) headers["x-usdbee-audio"] = audioConfig;
  return invoke<void>("video_encode_audio", body, { headers });
};
export const videoEncodeFinish = (sessionId: number, path: string, loop: boolean) =>
  invoke<void>(
    "video_encode_finish",
    {},
    {
      headers: {
        "x-usdbee-session": String(sessionId),
        "x-usdbee-path": encodeURIComponent(path),
        "x-usdbee-loop": loop ? "1" : "0",
      },
    },
  );
export const videoEncodeAbort = (sessionId: number) =>
  invoke<void>(
    "video_encode_abort",
    {},
    {
      headers: { "x-usdbee-session": String(sessionId) },
    },
  );

// Preferences and system
export const appBuildInfo = <T = unknown>() => invoke<T>("app_build_info");
export const compatStatus = <T = unknown>() => invoke<T>("compat_status");
export const setCompatPref = (mode: string) => invoke<void>("set_compat_pref", { mode });
export const gpuStatus = () => invoke<unknown>("gpu_status");
export const setGpuPref = (mode: string) => invoke<void>("set_gpu_pref", { mode });
export const frontendReady = () => invoke<void>("frontend_ready");
export const getLaunchOptions = <T = unknown>() => invoke<T>("get_launch_options");
export const getOmniverseUrl = () => invoke<string>("get_omniverse_url");
export const setOmniverseUrl = (url: string) => invoke<void>("set_omniverse_url", { url });
export const getUpdateAutoCheck = () => invoke<boolean>("get_update_auto_check");
export const isSelfUpdateSupported = () => invoke<boolean>("is_self_update_supported");
export const saveWindowState = () => invoke<void>("save_window_state");
export const showMainWindow = () => invoke<void>("show_main_window");

// MaterialX
export const getMtlxDocument = (stageId: number, filePath: string) =>
  invoke<string>("get_mtlx_document", { stageId, filePath });
