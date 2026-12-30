use super::manifest::RenderNode;
use super::open::{StageInfo, StageSummary};
use super::tree::PrimNode;
use super::types::{
    AttributeWrite, EditTargetInfo, LayerInfo, LayerSaveRequest, PrimAttributeWrites, UndoState,
};
use crate::audio::AudioSourceInfo;
use crate::cameras::CameraInfo;
use crate::lights::LightInfo;
use crate::materials::MaterialInfo;
use crate::parser::DependencyScan;
use crate::values::{PrimDetails, PrimVariantSets, ValuePayload};
use std::path::PathBuf;
use std::sync::mpsc;

pub enum StageRequest {
    Open {
        path: PathBuf,
        // usdz origin carried by the caller: the File > Open flow extracts
        // .usdz archives to the cache and opens the extracted .usdc, whose
        // suffix cannot reveal the origin. Plain path opens pass false; the
        // Open arm still derives direct .usdz opens from the suffix.
        is_usdz: bool,
        // Original archive for collision checks; direct opens can derive it
        // from `path`, while the extraction flow supplies it explicitly.
        source_usdz: Option<PathBuf>,
        // The dialog flow's extraction dir: owned by this stage for
        // cleanup — the owner thread deletes it (with the session layer
        // file) on Shutdown. Direct opens pass None.
        extraction_dir: Option<PathBuf>,
        reply: mpsc::Sender<Result<StageInfo, String>>,
    },
    GetTree {
        reply: mpsc::Sender<Result<Vec<PrimNode>, String>>,
    },
    // The dependency scan of the open stage: computed against the layers
    // the open already parsed, so the load pays one parse, not two.
    GetDependencies {
        reply: mpsc::Sender<Result<DependencyScan, String>>,
    },
    GetDetails {
        path: String,
        time: Option<f64>,
        reply: mpsc::Sender<Result<PrimDetails, String>>,
    },
    // Every composed prim carrying variant sets, sorted by path.
    ListVariantSets {
        reply: mpsc::Sender<Result<Vec<PrimVariantSets>, String>>,
    },
    GetManifest {
        time: Option<f64>,
        reply: mpsc::Sender<Result<Vec<RenderNode>, String>>,
    },
    // Audio prims in the open stage, rebuilt per request so generic
    // attribute edits are seen without cache invalidation.
    GetAudioSources {
        reply: mpsc::Sender<Result<Vec<AudioSourceInfo>, String>>,
    },
    // Time-delta manifest (playback/scrub): ONLY the time-dependent nodes
    // at `time` — sampled xformOps, geometry attrs, visibility or
    // PointInstancer arrays — plus the connector ancestors an in-place
    // update needs. Empty for a static stage; loads and edit refreshes
    // keep the full GetManifest.
    GetAnimatedManifest {
        time: Option<f64>,
        reply: mpsc::Sender<Result<Vec<RenderNode>, String>>,
    },
    // The stage's authored time-sample times (unioned, ascending): the
    // times playback/scrubbing snap to so the exact-f64-keyed MeshCache
    // hits across loop iterations and scrub revisits.
    GetTimeCodes {
        reply: mpsc::Sender<Result<Vec<f64>, String>>,
    },
    // How much of the authored code list the idle-gap warmup has pre-evaluated
    // since the last invalidation: `(warmed, total)`, both 0 when nothing is
    // queued yet. Progress only; the warmup itself needs no request.
    GetWarmupProgress {
        reply: mpsc::Sender<Result<(usize, usize), String>>,
    },
    // Dev/test hook, never sent by the app: turn the idle-gap warmup off so a
    // probe or a test measures caches it filled itself. Turning it off also
    // drops what it warmed (a cold read has to be cold at the first code), so
    // the next request pays full price.
    SetWarmupEnabled {
        enabled: bool,
        reply: mpsc::Sender<Result<(), String>>,
    },
    GetGeometry {
        path: String,
        time: Option<f64>,
        reply: mpsc::Sender<Result<Vec<u8>, String>>,
    },
    // One channel round trip for many geometry fetches (Phase 2.5 Task 3):
    // per-slot fail-soft (a bad path becomes an error slot), framed by
    // `frame_batch` so the whole batch either arrives complete or errors.
    GetGeometryBatch {
        paths: Vec<String>,
        time: Option<f64>,
        reply: mpsc::Sender<Result<Vec<u8>, String>>,
    },
    // One playback pose in one owner turn: the time-delta manifest as JSON
    // bytes plus the ordered path list and the geometry batch over those
    // paths, framed by `frame_pose`. Two serial invokes cost a dev-mode pose
    // more latency than the backend work; this is the same work, one hop.
    GetAnimatedPose {
        time: Option<f64>,
        reply: mpsc::Sender<Result<Vec<u8>, String>>,
    },
    GetMaterial {
        path: String,
        reply: mpsc::Sender<Result<MaterialInfo, String>>,
    },
    // Batched material fetch (Phase 2 Task 3): the same one-round-trip
    // shape as GetGeometryBatch, with each slot the JSON bytes of
    // MaterialInfo (or the error message) instead of a USDB frame.
    GetMaterialBatch {
        paths: Vec<String>,
        reply: mpsc::Sender<Result<Vec<u8>, String>>,
    },
    // Every stage light (Round 2 F4), read once per load. Always at the
    // default time: light attributes are not refreshed during playback.
    GetLights {
        reply: mpsc::Sender<Result<Vec<LightInfo>, String>>,
    },
    // Every stage camera (Round 2 F5), read once per load. Always at the
    // default time: camera attributes are not refreshed during playback.
    GetCameras {
        reply: mpsc::Sender<Result<Vec<CameraInfo>, String>>,
    },
    SetValue {
        path: String,
        name: String,
        value: ValuePayload,
        // USD time code (frames), never seconds; None = the default value.
        time: Option<f64>,
        reply: mpsc::Sender<Result<(), String>>,
    },
    // One commit's writes as ONE layer transaction: the mode op, its pivot
    // residual translate and the xformOpOrder undo together. Sent as separate
    // SetValues they seal one undo entry each, and reverting an op value the
    // order no longer carries changes no matrix (dead undo presses).
    SetValues {
        path: String,
        writes: Vec<AttributeWrite>,
        clear_names: Vec<String>,
        reply: mpsc::Sender<Result<(), String>>,
    },
    // One multi-prim commit as ONE layer transaction: every prim's writes and
    // clears author together so one undo entry reverts them all.
    SetValuesBatch {
        items: Vec<PrimAttributeWrites>,
        reply: mpsc::Sender<Result<(), String>>,
    },
    SetMetadata {
        path: String,
        key: String,
        value: ValuePayload,
        reply: mpsc::Sender<Result<(), String>>,
    },
    SetVariantSelection {
        path: String,
        variant_set: String,
        // None clears the set's selection on the edit target.
        selection: Option<String>,
        reply: mpsc::Sender<Result<(), String>>,
    },
    // None clears the prim's material:binding targets (the material prims
    // under /Looks stay — the arm documents the shortcut).
    SetPrimTexture {
        path: String,
        texture: Option<String>,
        reply: mpsc::Sender<Result<(), String>>,
    },
    GetEditTarget {
        reply: mpsc::Sender<Result<EditTargetInfo, String>>,
    },
    // None = the session layer; Some(identifier) = a layer in this stage.
    SetEditTarget {
        identifier: Option<String>,
        reply: mpsc::Sender<Result<(), String>>,
    },
    ListDirtyLayers {
        reply: mpsc::Sender<Result<Vec<LayerInfo>, String>>,
    },
    // The only command that writes USD content to disk; nothing else in
    // USDBEE ever does. SaveStageAsUsdz below also writes, but a NEW
    // archive from the composed stage — never a layer file.
    SaveLayers {
        requests: Vec<LayerSaveRequest>,
        reply: mpsc::Sender<Result<(), String>>,
    },
    // Save As usdz: repack the composed stage (session edits included) into
    // a NEW .usdz archive. Not a layer save — it does not go through the
    // save_layers rules, does not mark layers clean, and does not emit
    // usd-stage-changed (the open stage's composition is unchanged).
    SaveStageAsUsdz {
        path: String,
        reply: mpsc::Sender<Result<(), String>>,
    },
    Undo {
        reply: mpsc::Sender<Result<bool, String>>,
    },
    Redo {
        reply: mpsc::Sender<Result<bool, String>>,
    },
    GetUndoState {
        reply: mpsc::Sender<Result<UndoState, String>>,
    },
    // The Task 6 text layer editor: the usda text of one stage layer, the
    // import that replaces a layer's in-memory content (parse first, replace
    // only on success, never touch any file), and the list of every stage
    // layer for the editor's selector.
    ExportLayerText {
        identifier: String,
        reply: mpsc::Sender<Result<String, String>>,
    },
    ImportLayerText {
        identifier: String,
        text: String,
        reply: mpsc::Sender<Result<(), String>>,
    },
    ListStageLayers {
        reply: mpsc::Sender<Result<Vec<LayerInfo>, String>>,
    },
    // Close: the owner deletes its session layer file and its extraction
    // dir (the cleanup paths the open recorded), drops the stage, replies,
    // and exits. The map entry is removed by the close_stage caller.
    Shutdown {
        reply: mpsc::Sender<Result<(), String>>,
    },
    // One list_stages entry: the owner reports its own id, root layer and
    // dirty-layer count from its ledger.
    GetSummary {
        reply: mpsc::Sender<Result<StageSummary, String>>,
    },
}
