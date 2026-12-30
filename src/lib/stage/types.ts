// TS mirrors of the Tauri backend serde types (src-tauri/src/stage.rs and
// src-tauri/src/values.rs). Keys are snake_case to match serde's field
// names exactly — no rename attrs are set on the Rust side, so field names
// serialize verbatim (already snake_case).

// Rust stage.rs::EditTargetInfo / LayerInfo / LayerSaveRequest — the
// Phase 3 editing surface (edit target switching, dirty layers, saving).
export interface EditTargetInfo {
  layer_identifier: string;
  is_session: boolean;
  // True when the stage was opened from a .usdz package (direct or via the
  // dialog extraction flow): saving layers is refused and the UI offers
  // Save As usdz instead (the backend command itself accepts any stage).
  is_usdz_stage: boolean;
}

export interface LayerInfo {
  identifier: string;
  // Where the layer was read from; null for anonymous layers.
  original_path: string | null;
  is_session: boolean;
}

export interface LayerSaveRequest {
  identifier: string;
  path: string;
}

// Rust stage.rs::UndoState — undo/redo availability (Phase 3 Task 5).
export interface UndoState {
  can_undo: boolean;
  can_redo: boolean;
}

export interface StageInfo {
  // The keyed stage map's id (first id is 1); 0 means "no stage" on the
  // frontend. Every stage-scoped command takes it as its stage_id param.
  stage_id: number;
  root_layer: string;
  time_codes_per_second: number;
  start_time_code: number;
  end_time_code: number;
  composition_errors: string[];
  // Limits the loader reports without failing the open (skipped unsupported
  // files). Optional: an older backend omits the field.
  composition_notices?: string[];
  // "Y" or "Z"; the backend defaults anything unreadable to "Y".
  up_axis: string;
}

// Rust stage.rs::StageSummary — one open stage as list_stages reports it.
// dirty_count is the number of layers with unsaved edits.
export interface StageSummary {
  stage_id: number;
  root_identifier: string;
  dirty_count: number;
}

// The payload of the usd-stage-changed event: which stage changed and
// which prim paths were touched.
export interface StageChangedEvent {
  stage_id: number;
  paths: string[];
}

export interface PrimNode {
  path: string;
  name: string;
  type_name: string;
  kind: string;
  is_active: boolean;
  is_instance: boolean;
  is_abstract: boolean;
  children: PrimNode[];
}

// Rust stage.rs::RenderNode — render manifest node (Phase 2). `transform`
// and each entry of `instances` are [f64; 16], row-major 4x4 in the USD
// row-vector convention (translation in the last row), same as
// PrimDetails.local_transform.
export interface RenderNode {
  path: string;
  name: string;
  type_name: string;
  has_geometry: boolean;
  animated: boolean;
  // The node's OWN geometry attrs (points/normals/widths/primvars, Task 6
  // ruling) have authored time samples — per-step geometry refetch happens
  // only for these; `animated` additionally covers transform motion.
  geometry_animated: boolean;
  material: string | null;
  // Authored Gprim.doubleSided; true by default only on Plane.
  double_sided: boolean;
  // Rust always serializes; optional for existing test literals.
  instance_root?: string | null;
  prototype_paths?: string[];
  prototype_instance_counts?: number[];
  instances: number[][];
  transform: number[];
  visible: boolean;
  children: RenderNode[];
}

// Rust audio.rs::AudioSourceInfo — one audio prim as get_audio_sources
// reports it. Audio prims stay out of the RenderNode manifest.
export interface AudioSourceInfo {
  path: string;
  name: string;
  type_name: string;
  file_path: string | null;
  gain: number;
  aural_mode: string;
  playback_mode: string;
  start_time: number;
  end_time: number;
  media_offset: number;
  transform: number[];
}

// Rust tessellation.rs::pack_geometry header — first 20 bytes of the
// get_geometry_data payload, little-endian. flags: bit0 has_normals,
// bit1 has_uvs, bit2 has_colors.
export interface GeometryHeader {
  magic: number;
  version: number;
  vertex_count: number;
  index_count: number;
  flags: number;
}

// serde_json::Value — arbitrary JSON (number, string, bool, null, array...).
export interface ValuePayload {
  type: string;
  data: unknown;
  truncated?: boolean;
  count?: number;
}

// Rust stage.rs::AttributeWrite — one attribute value in a batched commit
// (set_attribute_values). `time` is a USD time code (frames); null authors
// the default value.
export interface AttributeWritePayload {
  name: string;
  value: ValuePayload;
  time: number | null;
}

// Rust stage.rs::PrimAttributeWrites — one prim's entry in a multi-prim
// commit (set_attribute_values_batch). Inner keys stay snake_case to match
// serde (`clear_names`).
export interface PrimAttributeWritesPayload {
  path: string;
  writes: AttributeWritePayload[];
  clear_names?: string[];
}

// Rust materials.rs::UvTransform — the UsdTransform2d feeding a texture's
// `st`, composed as `result = in * scale * rotate + translation` (rotation
// counter-clockwise in degrees around the origin).
export interface UvTransform {
  scale: number[];
  translation: number[];
  rotation: number;
}

// Rust materials.rs::TextureInfo — a texture outside the per-input list
// (the normal map): its file path and the primvar its UVs come from.
export interface TextureInfo {
  file_path: string;
  st_primvar: string;
  wrap_s?: string | null;
  wrap_t?: string | null;
  uv_transform?: UvTransform | null;
  value_scale?: number[] | null;
  value_bias?: number[] | null;
  color_space?: string | null;
}

// Rust materials.rs::UdimTile — one tile of a UDIM texture: its 4-digit tile
// number (1001, 1002, ...) and the tile file, resolved to a frontend-fetchable
// path.
export interface UdimTile {
  tile: number;
  file_path: string;
}

// Rust materials.rs::TextureInput — one PreviewSurface input fed by a
// UsdUVTexture. `file_path` is frontend-fetchable when the file exists,
// else the unresolved spelling (fetch it and fall back on failure).
// `udim_tiles` is the sibling tile set when `file_path` names a UDIM pattern
// (the `<UDIM>` token or one numbered tile); absent otherwise.
export interface TextureInput {
  input: string;
  file_path: string;
  st_primvar: string;
  wrap_s?: string | null;
  wrap_t?: string | null;
  uv_transform?: UvTransform | null;
  value_scale?: number[] | null;
  value_bias?: number[] | null;
  color_space?: string | null;
  udim_tiles?: UdimTile[] | null;
}

// Rust materials.rs::PreviewSurface — serialized UsdPreviewSurface channels.
// Unauthored channels fold the USD node definition's defaults (the converter
// applies no three.js default to a found UsdPreviewSurface), except
// specular_color, which is authored-only so three's ior-derived F0 survives.
// The widened channels carry serde(default) on the Rust side, so an older
// payload may omit them: undefined and null both mean "unauthored".
export interface PreviewSurface {
  diffuse_color: ValuePayload | null;
  roughness: number | null;
  metallic: number | null;
  opacity: number | null;
  normal: TextureInfo | null;
  textures: TextureInput[];
  emissive_color?: ValuePayload | null;
  specular_color?: ValuePayload | null;
  clearcoat?: number | null;
  clearcoat_roughness?: number | null;
  opacity_threshold?: number | null;
  ior?: number | null;
  // Serialized for completeness; three.js has no occlusion scalar slot.
  occlusion?: number | null;
  transmission?: number | null;
  transmission_color?: ValuePayload | null;
}

// Rust materials.rs::Displacement — the material's displacement terminal: a
// scale from an authored constant, or the file a UsdUVTexture feeds it.
// `st_primvar` names the UV set a map would read, authored or not.
export interface Displacement {
  scale?: number | null;
  file_path?: string | null;
  st_primvar: string;
}

// Rust materials.rs::MaterialInfo — get_material_data payload. `name` is
// the material prim name (or the prim name when unbound); `surface` is null
// when no UsdPreviewSurface is found (unbound or unknown shader id).
// `displacement`/`has_volume` carry serde(default), so an older payload may
// omit them.
export interface MaterialInfo {
  name: string;
  surface: PreviewSurface | null;
  displacement?: Displacement | null;
  has_volume?: boolean;
  // Where a dangling material:binding points into a MaterialX document (no
  // .mtlx layer format, so the target prim never composes); null when the
  // binding is no MaterialX reference.
  mtlx_source?: MtlxSource | null;
  // MaterialX graph authored inline in USD (`outputs:mtlx:surface`), shaped
  // like document.ts::MtlxMaterial in snake_case. Used only as a fallback
  // when no UsdPreviewSurface exists.
  embedded_mtlx?: EmbeddedMtlx | null;
}

// Rust mtlx.rs::MtlxSource — the MaterialX document a binding points into and
// the material name inside it. `file_path` is absolute when the document
// exists, the authored spelling otherwise.
export interface MtlxSource {
  file_path: string;
  material_name: string;
}

// Rust mtlx.rs::EmbeddedMtlx — an inline MaterialX graph. `constants` is a map
// keyed by surface input name; `images`/`normal_maps` carry absolute paths when
// the file resolves.
export interface EmbeddedMtlx {
  name: string;
  surface_type: string;
  constants: Record<string, EmbeddedConstant>;
  images: EmbeddedImage[];
  normal_maps: EmbeddedNormalMap[];
  authored_inputs: string[];
  node_types: string[];
  unresolved: string[];
}

export interface EmbeddedConstant {
  value: number[];
  type: string;
}

export interface EmbeddedImage {
  name: string;
  file_path: string;
  color_space: string;
}

export interface EmbeddedNormalMap {
  name: string;
  file_path: string;
}

// Rust lights.rs::Shaping — the ShapingAPI cone a light applies. Both fields
// fold the schema fallback (90 degrees, 0 softness); the object is present
// only where the prim applies ShapingAPI.
export interface Shaping {
  cone_angle: number;
  cone_softness: number;
}

// Rust lights.rs::LightInfo — get_stage_lights payload, one entry per light
// prim. `kind` is "sphere" | "disk" | "rect" | "cylinder" | "distant" |
// "dome" (PortalLight/GeometryLight/LightFilter are skipped). `enabled` is
// the prim's computed visibility: USD has no per-light enable input, so
// `visibility = "invisible"` is the off switch. `intensity`, `exposure`,
// `color` and the size fields fold the UsdLux schema fallback. The optional
// fields carry serde(default), so an older payload may omit them: undefined
// and null both mean "not this kind". `texture_file` is the resolved,
// frontend-fetchable path (authored spelling when the file is missing).
export interface LightInfo {
  path: string;
  kind: "sphere" | "disk" | "rect" | "cylinder" | "distant" | "dome";
  intensity: number;
  exposure: number;
  color: number[];
  enabled: boolean;
  normalize: boolean;
  casts_shadow: boolean;
  radius?: number | null;
  angle?: number | null;
  width?: number | null;
  height?: number | null;
  length?: number | null;
  shaping?: Shaping | null;
  texture_file?: string | null;
  // Row-major 4x4 in the USD row-vector convention (translation in the last
  // row), the same shape as PrimDetails.world_transform. Absent or null when
  // the prim's xform stack cannot be evaluated: the light still answers, and
  // the viewport falls back to its shared anchor.
  world_transform?: number[] | null;
}

// Rust cameras.rs::CameraInfo — get_stage_cameras payload, one entry per
// camera prim. `name` is the prim's own name (the last path component).
// `projection` is "perspective" | "orthographic". `focal_length`, both
// apertures and `projection` fold the UsdGeom schema fallback (50, 20.9550,
// 15.2908, perspective); `clipping_range` is authored-only and null/absent
// when the prim authors none (USD's 1..1000000 fallback is scene-scale
// dependent, so the viewer picks its own near/far). Vertical FOV:
// 2 * atan(vertical_aperture / (2 * focal_length)).
// `world_transform` is row-major in the USD row-vector convention
// (translation in the last row), the same shape as PrimDetails.world_transform;
// the forward axis is the negated third row. A camera whose xform stack cannot
// be evaluated is absent from the payload: it has no place to look through.
export interface CameraInfo {
  path: string;
  name: string;
  projection: "perspective" | "orthographic";
  focal_length: number;
  horizontal_aperture: number;
  vertical_aperture: number;
  clipping_range?: [number, number] | null;
  world_transform: number[];
}

export interface AttributeInfo {
  name: string;
  type_name: string;
  variability: string;
  authored: boolean;
  value: ValuePayload;
}

export interface VariantSetInfo {
  name: string;
  authored_selection: string | null;
  options: string[];
}

// Rust values.rs::PrimVariantSets — one prim's variant sets in the
// stage-wide inventory (list_variant_sets); prims without sets are omitted.
export interface PrimVariantSets {
  path: string;
  sets: VariantSetInfo[];
}

export interface PrimDetails {
  path: string;
  type_name: string;
  kind: string;
  is_active: boolean;
  is_instance: boolean;
  // Rust always serializes; optional only for hand-built test literals
  is_instance_proxy?: boolean;
  is_abstract: boolean;
  instance_of: string | null;
  attributes: AttributeInfo[];
  // Rust Vec<(String, ValuePayload)>: serde serializes a tuple as a JSON
  // array, so this is a list of [field, value] pairs, not an object.
  metadata: [string, ValuePayload][];
  variant_sets: VariantSetInfo[];
  composition_arcs: string[];
  // Rust [f64; 16], row-major 4x4; identity for a prim without an authored
  // xformOpOrder; null only when an op in the chain cannot be evaluated.
  local_transform: number[] | null;
  world_transform: number[] | null;
}
