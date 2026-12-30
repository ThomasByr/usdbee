use super::authoring::*;
use super::caches::*;
use super::layers::*;
use super::manifest::*;
use super::mutation::*;
use super::open::*;
use super::resolve::*;
use super::tree::*;
use super::warmup::*;
use super::wire::*;
use super::*;
use crate::audio::serialize_audio_sources;
use crate::cameras::stage_cameras;
use crate::lights::stage_lights;
use crate::parser::{dependency_scan_from_stage, display_path, DependencyScan};
use crate::skinning::SkelCache;
use crate::values::{serialize_details, stage_variant_sets};
use openusd::usd::{ApplyMode, ReplayStage, UndoStage};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

/// Map-level `usd-stage-changed` emitter: called with the stage's id and
/// the edited prim paths after each successful mutation. lib.rs bridges it
/// to the Tauri event (payload `{ "stage_id", "paths" }`); tests capture
/// it in a channel. Arc so StageState can hand one clone to every spawned
/// owner thread.
pub type StageEventSink = Arc<dyn Fn(u64, &[String]) + Send + Sync>;

/// A sink that swallows every emission (tests that ignore events).
pub fn noop_sink() -> StageEventSink {
    Arc::new(|_stage_id: u64, _paths: &[String]| {})
}

/// The keyed stage map: one entry per open stage, each owning a fresh
/// owner thread (and its caches). The id counter starts at 1 — 0 stays
/// reserved as the frontend's "no stage".
pub struct StageState {
    stages: Mutex<HashMap<u64, StageHandle>>,
    next_id: AtomicU64,
    sink: StageEventSink,
}

struct StageHandle {
    sender: mpsc::Sender<StageRequest>,
    // Tessellations the owner's MeshCache filled since the last Open.
    // Shared handle so tests (and any introspection) can count real
    // tessellation work without reaching into the owner thread; used by
    // the dedup pin.
    tessellations: Arc<AtomicUsize>,
    // Tree serialize_tree calls since the last Open: a cache-miss count, so
    // tests can tell a kept stage_tree from a rebuilt one (the warm-path
    // pins). Cold clears and rebuilds leave it where it was.
    tree_serializations: Arc<AtomicUsize>,
    // Pose frame cache hits since the last Open: a repeated playhead time
    // served from the assembled frame instead of a fresh delta walk, which
    // is what the frame-cache pins assert without timing anything.
    pose_frame_hits: Arc<AtomicUsize>,
}

impl StageState {
    pub fn new(sink: StageEventSink) -> Self {
        StageState {
            stages: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            sink,
        }
    }

    /// The sender of one open stage — every stage-scoped command routes
    /// through this lookup, so an unknown or closed id is one readable
    /// error for every command shape.
    pub fn sender(&self, stage_id: u64) -> Result<mpsc::Sender<StageRequest>, String> {
        self.stages
            .lock()
            .map_err(|_| "stage map lock poisoned".to_string())?
            .get(&stage_id)
            .map(|handle| handle.sender.clone())
            .ok_or_else(|| format!("no stage {}", stage_id))
    }

    pub fn mesh_tessellations(&self, stage_id: u64) -> Result<usize, String> {
        self.stages
            .lock()
            .map_err(|_| "stage map lock poisoned".to_string())?
            .get(&stage_id)
            .map(|handle| handle.tessellations.load(Ordering::Relaxed))
            .ok_or_else(|| format!("no stage {}", stage_id))
    }

    pub fn stage_tree_serializations(&self, stage_id: u64) -> Result<usize, String> {
        self.stages
            .lock()
            .map_err(|_| "stage map lock poisoned".to_string())?
            .get(&stage_id)
            .map(|handle| handle.tree_serializations.load(Ordering::Relaxed))
            .ok_or_else(|| format!("no stage {}", stage_id))
    }

    pub fn pose_frame_hits(&self, stage_id: u64) -> Result<usize, String> {
        self.stages
            .lock()
            .map_err(|_| "stage map lock poisoned".to_string())?
            .get(&stage_id)
            .map(|handle| handle.pose_frame_hits.load(Ordering::Relaxed))
            .ok_or_else(|| format!("no stage {}", stage_id))
    }

    /// The dependency scan of one open stage, from its own owner: the scan
    /// walks the layers the owner parsed, so the caller pays no second
    /// parse of the root layer.
    pub fn get_dependencies(&self, stage_id: u64) -> Result<DependencyScan, String> {
        let sender = self.sender(stage_id)?;
        let (reply, response) = mpsc::channel();
        sender
            .send(StageRequest::GetDependencies { reply })
            .map_err(|_| "stage service unavailable".to_string())?;
        response
            .recv()
            .map_err(|_| "stage service unavailable".to_string())?
    }

    /// Open a stage as a NEW map entry: mint the id, spawn a fresh owner
    /// thread, send the Open, and wait for the reply. A failed open removes
    /// only the entry it created (and shuts the fresh owner down, cleaning
    /// up what it recorded); every other stage is untouched.
    pub fn open(
        &self,
        path: &Path,
        is_usdz: bool,
        source_usdz: Option<&Path>,
        extraction_dir: Option<&Path>,
    ) -> Result<StageInfo, String> {
        let stage_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = mpsc::channel();
        let tessellations = Arc::new(AtomicUsize::new(0));
        let tree_serializations = Arc::new(AtomicUsize::new(0));
        let pose_frame_hits = Arc::new(AtomicUsize::new(0));
        spawn_stage_owner_for(
            stage_id,
            self.sink.clone(),
            receiver,
            tessellations.clone(),
            tree_serializations.clone(),
            pose_frame_hits.clone(),
        );
        self.stages
            .lock()
            .map_err(|_| "stage map lock poisoned".to_string())?
            .insert(
                stage_id,
                StageHandle {
                    sender: sender.clone(),
                    tessellations,
                    tree_serializations,
                    pose_frame_hits,
                },
            );
        let (reply, response) = mpsc::channel();
        if sender
            .send(StageRequest::Open {
                path: path.to_path_buf(),
                is_usdz,
                source_usdz: source_usdz.map(Path::to_path_buf),
                extraction_dir: extraction_dir.map(Path::to_path_buf),
                reply,
            })
            .is_err()
        {
            // The fresh owner died before accepting the open: leave no
            // entry behind (nothing was opened, nothing to clean up).
            self.abandon(stage_id, sender);
            return Err("stage service unavailable".to_string());
        }
        match response.recv() {
            Ok(Ok(info)) => Ok(info),
            Ok(Err(error)) => {
                self.abandon(stage_id, sender);
                Err(error)
            }
            Err(_) => {
                self.abandon(stage_id, sender);
                Err("stage service unavailable".to_string())
            }
        }
    }

    /// Remove a failed open's entry and shut its fresh owner down so the
    /// thread (and its recorded cleanup paths) cannot outlive the error.
    fn abandon(&self, stage_id: u64, sender: mpsc::Sender<StageRequest>) {
        if let Ok(mut stages) = self.stages.lock() {
            stages.remove(&stage_id);
        }
        let (reply, response) = mpsc::channel();
        if sender.send(StageRequest::Shutdown { reply }).is_ok() {
            let _ = response.recv();
        }
    }

    /// Close one stage: remove the map entry first (commands against the
    /// id fail readably from here on), then let the owner delete its
    /// session file and extraction dir, drop the stage, and exit. Closing
    /// the last stage is fine — the frontend shows its empty state.
    pub fn close_stage(&self, stage_id: u64) -> Result<(), String> {
        let handle = {
            let mut stages = self
                .stages
                .lock()
                .map_err(|_| "stage map lock poisoned".to_string())?;
            stages
                .remove(&stage_id)
                .ok_or_else(|| format!("no stage {}", stage_id))?
        };
        let (reply, response) = mpsc::channel();
        handle
            .sender
            .send(StageRequest::Shutdown { reply })
            .map_err(|_| "stage service unavailable".to_string())?;
        response
            .recv()
            .map_err(|_| "stage service unavailable".to_string())?
    }

    /// Every open stage with its root layer and dirty-layer count. Owners
    /// answer through their channels; a dead owner is skipped, not fatal.
    pub fn list_stages(&self) -> Result<Vec<StageSummary>, String> {
        let senders: Vec<(u64, mpsc::Sender<StageRequest>)> = {
            let stages = self
                .stages
                .lock()
                .map_err(|_| "stage map lock poisoned".to_string())?;
            stages
                .iter()
                .map(|(stage_id, handle)| (*stage_id, handle.sender.clone()))
                .collect()
        };
        let mut summaries = Vec::with_capacity(senders.len());
        for (stage_id, sender) in senders {
            let (reply, response) = mpsc::channel();
            if sender.send(StageRequest::GetSummary { reply }).is_err() {
                continue;
            }
            if let Ok(Ok(summary)) = response.recv() {
                summaries.push(summary);
            } else {
                log::warn!("stage {} did not report a summary", stage_id);
            }
        }
        Ok(summaries)
    }
}

/// Actor-side `usd-stage-changed` emitter: called with the edited prim
/// paths after each successful mutation. lib.rs bridges it to the Tauri
/// event; tests capture it in a channel.
pub(crate) type StageChangeSink = Box<dyn Fn(&[String]) + Send>;

/// Spawn the owner thread of one stage id. The per-thread actor is
/// unchanged from the single-stage era: one thread, one stage, one cache
/// set; only the entry point is keyed now.
fn spawn_stage_owner_for(
    stage_id: u64,
    event_sink: StageEventSink,
    receiver: mpsc::Receiver<StageRequest>,
    tessellations: Arc<AtomicUsize>,
    tree_serializations: Arc<AtomicUsize>,
    pose_frame_hits: Arc<AtomicUsize>,
) {
    let owner_counter = tessellations.clone();
    let owner_frame_hits = pose_frame_hits.clone();
    // Deep prim nesting recurses through the stage walk and overflows the
    // default ~2 MiB thread stack, aborting the process (audit case F7).
    let spawned = thread::Builder::new()
        .stack_size(32 * 1024 * 1024)
        .name("stage-owner".into())
        .spawn(move || {
            // Bind the map-level (id, paths) sink to this stage's id so the
            // loop's emission call sites stay one-arg.
            let sink: Option<StageChangeSink> = Some(Box::new(move |paths: &[String]| {
                event_sink(stage_id, paths)
            }));
            // The stage lives wrapped in openusd's capture recorders: the
            // UndoStage (inverse diffs, bounded UNDO_DEPTH) and the ReplayStage
            // (forward diffs) both install their sinks on the one underlying
            // stage — the wrappers compose (each installs its own observer on the
            // shared stage through `add_observer`, pinned by the undo/redo tests).
            // Every read and mutation goes through their `Deref<Target = Stage>`.
            let mut current_stage: Option<UndoStage> = None;
            let mut current_replay: Option<ReplayStage> = None;
            let mut mesh_cache = MeshCache::with_counter(owner_counter.clone());
            // Assembled pose frames by queried time, on the same lifecycle as the
            // mesh cache: a warm pose is then a lookup plus the reply's one copy.
            let mut pose_frames = PoseFrameCache::with_counter(owner_frame_hits.clone());
            // Sampled local matrices by (prim, time), beside the mesh cache: the
            // animated half of the walk's transform, memoized across calls and
            // cleared wherever the caches clear.
            let mut transform_memo = new_transform_memo();
            // Composed xform sources by prim path: the queries replay one resolved
            // source across time codes instead of re-walking the composition graph
            // per (prim, time). `Open` and every edit seam clear it (entries hold
            // the stage they belong to, and `holds` is cached per stack build).
            let mut xform_queries = XformQueries::new();
            // The time-independent manifest skeleton, built by the first manifest
            // call after an open; cleared on Open (like the geometry MeshCache).
            let mut manifest_skeleton: Option<ManifestSkeleton> = None;
            // The built prim tree, riding the same epoch as the skeleton: cleared
            // wherever the skeleton is (Open and every committed mutation).
            let mut stage_tree: Option<Vec<PrimNode>> = None;
            // One entry per committed user mutation, mirroring the UndoStage's
            // bounded stack (both cap at UNDO_DEPTH; the crate evicts the oldest
            // transaction, the journal pops its front). `redo_stack` holds the
            // entries undo popped, newest-undo-first.
            let mut undo_journal: VecDeque<MutationEntry> = VecDeque::new();
            let mut redo_stack: Vec<MutationEntry> = Vec::new();
            // Edit-target layers with unsaved edits, as per-layer applied/saved
            // counts so undo/redo restore the dirty set coherently; cleared on
            // Open. The crate's `Layer::is_dirty` is `unsaved || !data
            // .is_empty()`, and `unsaved` sticks from a commit until the next
            // `save` (sdf/layer.rs 449, 1566, 674 in 0.9.0): it cannot see an undo
            // that lands back on the saved content, and `export` never clears it,
            // so a session layer would stay dirty for good. Dirty tracking stays
            // owner-side (pinned by `crate_dirty_flag_against_the_ledger_states`).
            let mut dirty_ledger = LayerLedger::new();
            // Stamped at Open from the request's usdz-origin flag OR the opened
            // path's suffix; a usdz-opened stage cannot save layers (Task 7
            // adds the Save As usdz path).
            let mut stage_is_usdz = false;
            let mut stage_source_usdz: Option<PathBuf> = None;
            // Requested-render-path -> geometry-cache-key resolutions, shared by
            // the geometry/material arms; cleared on Open. Prototype resolution
            // measured 0.4 ms/call (Task 1 profile c): memoizing turns repeats
            // and batch dups into map lookups.
            let mut resolve_memo = ResolveMemo::new();
            // Populated skel queries per SkelRoot, on the same lifecycle as the mesh
            // cache whose tessellations consume them: a rig walks each SkelRoot once
            // per time code instead of once per skinned mesh.
            let mut skel_cache = SkelCache::new();
            // Cleanup paths this owner owns: the session layer file its open
            // wrote and the dialog flow's extraction dir. Deleted on Shutdown
            // (close_stage or a failed open's cleanup).
            let mut session_path: Option<PathBuf> = None;
            let mut extraction_dir: Option<PathBuf> = None;
            // The idle-gap warmup queue: the authored codes still to pre-evaluate
            // and how many are done. `None` = nothing queued (nothing walked yet
            // in this epoch, or an invalidation dropped it); refilled from the
            // manifest skeleton on the next idle gap.
            let mut warm: Warmup = None;
            // The warmup's only off switch (dev/test): see SetWarmupEnabled.
            let mut warmup_enabled = true;
            // Set when a warm step's evaluation panicked: the caches may hold
            // torn state, so the idle branch blocks until the next Open.
            let mut warmup_poisoned = false;
            // When the last pose or codes request was served: the idle gap warms
            // only once this is WARMUP_QUIET_MS old, so playback's queue gaps are
            // not spent on warm steps. `None` = no such request yet (a fresh open),
            // which keeps the plain load-then-idle warmup immediate.
            let mut last_pose_at: Option<Instant> = None;
            loop {
                let request = match receiver.try_recv() {
                    Ok(request) => request,
                    // Idle: spend one gap on one warm pose, then poll again so a
                    // command that arrived meanwhile is served before the next.
                    Err(mpsc::TryRecvError::Empty)
                        if warmup_enabled
                            && !warmup_poisoned
                            && last_pose_at.is_none_or(|at| {
                                at.elapsed() >= Duration::from_millis(WARMUP_QUIET_MS)
                            }) =>
                    {
                        match warm_one_step(
                            current_stage.as_deref(),
                            &mut mesh_cache,
                            &mut pose_frames,
                            &mut resolve_memo,
                            &mut skel_cache,
                            &mut transform_memo,
                            &mut xform_queries,
                            &mut manifest_skeleton,
                            &mut warm,
                        ) {
                            WarmStep::Stepped(true) => continue,
                            WarmStep::Poisoned => {
                                warmup_poisoned = true;
                                continue;
                            }
                            WarmStep::Stepped(false) => match receiver.recv() {
                                Ok(request) => request,
                                Err(_) => break,
                            },
                        }
                    }
                    // Still inside the quiet window: sleep only the remainder of
                    // it, so an owner left idle after a load or a pause wakes up
                    // to warm instead of blocking here until the next command. A
                    // command arriving meanwhile still returns immediately.
                    Err(mpsc::TryRecvError::Empty)
                        if warmup_enabled
                            && !warmup_poisoned
                            && last_pose_at.is_some_and(|at| {
                                at.elapsed() < Duration::from_millis(WARMUP_QUIET_MS)
                            }) =>
                    {
                        let quiet = Duration::from_millis(WARMUP_QUIET_MS);
                        let left = last_pose_at
                            .map(|at| quiet.saturating_sub(at.elapsed()))
                            .unwrap_or(quiet);
                        match receiver.recv_timeout(left) {
                            Ok(request) => request,
                            Err(mpsc::RecvTimeoutError::Timeout) => continue,
                            Err(mpsc::RecvTimeoutError::Disconnected) => break,
                        }
                    }
                    Err(mpsc::TryRecvError::Empty) => match receiver.recv() {
                        Ok(request) => request,
                        Err(_) => break,
                    },
                    Err(mpsc::TryRecvError::Disconnected) => break,
                };
                match request {
                    StageRequest::Open {
                        path,
                        is_usdz,
                        source_usdz,
                        extraction_dir: requested_extraction_dir,
                        reply,
                    } => {
                        // Recorded before the attempt: a failed open shuts this
                        // fresh owner down (StageState::open), and the cleanup
                        // then removes the extraction dir with it.
                        extraction_dir = requested_extraction_dir;
                        let response = catch_unwind(AssertUnwindSafe(|| {
                            let (stage, mut info) = open_stage(&path)?;
                            info.stage_id = stage_id;
                            // Both wrappers install their sinks on the one
                            // stage before either replaces the old slots, so a
                            // panic between the wraps cannot strand recorders
                            // on a stage the owner then discards.
                            let replay = ReplayStage::from(stage.clone());
                            let undo = UndoStage::with_capacity(stage, UNDO_DEPTH);
                            current_stage = Some(undo);
                            current_replay = Some(replay);
                            Ok(info)
                        }))
                        .unwrap_or_else(panic_reply);
                        if response.is_ok() {
                            let direct_usdz = path
                                .extension()
                                .and_then(|extension| extension.to_str())
                                .is_some_and(|extension| extension.eq_ignore_ascii_case("usdz"));
                            stage_is_usdz = is_usdz || direct_usdz;
                            stage_source_usdz =
                                source_usdz.or_else(|| direct_usdz.then_some(path.clone()));
                            mesh_cache.clear();
                            pose_frames.clear();
                            transform_memo.clear();
                            xform_queries.clear();
                            warm = None;
                            warmup_poisoned = false;
                            manifest_skeleton = None;
                            stage_tree = None;
                            resolve_memo.clear();
                            skel_cache.clear();
                            dirty_ledger.clear();
                            undo_journal.clear();
                            redo_stack.clear();
                            owner_counter.store(0, Ordering::Relaxed);
                            owner_frame_hits.store(0, Ordering::Relaxed);
                            tree_serializations.store(0, Ordering::Relaxed);
                            // The session layer file this open created: the
                            // owner deletes it on Shutdown (the ride-along
                            // temp-file cleanup — session edits are never
                            // saved, so close is the only cleanup they need).
                            session_path = current_stage.as_ref().and_then(|stage| {
                                stage
                                    .session_layer()
                                    .and_then(|layer| layer.resolved_path().map(PathBuf::from))
                            });
                        }
                        let _ = reply.send(response);
                    }
                    StageRequest::GetTree { reply } => {
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                if stage_tree.is_none() {
                                    // A failed build leaves the cache empty, so
                                    // the next call retries instead of serving it.
                                    stage_tree = Some(serialize_tree(stage)?);
                                    // Only the rebuild counts: a cache hit is the
                                    // warm keep this counter exists to pin.
                                    tree_serializations.fetch_add(1, Ordering::Relaxed);
                                }
                                match stage_tree {
                                    // Clone-on-reply: the cache keeps its own copy.
                                    Some(ref tree) => Ok(tree.clone()),
                                    None => Err("stage tree build failed".to_string()),
                                }
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                    StageRequest::GetDependencies { reply } => {
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                // The root layer's own identifier anchors the
                                // entry keys and keeps the walk on the layers
                                // this stage already holds.
                                dependency_scan_from_stage(
                                    stage,
                                    Path::new(stage.root_layer().identifier()),
                                )
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                    StageRequest::GetDetails { path, time, reply } => {
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                serialize_details(stage, &path, time)
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                    StageRequest::ListVariantSets { reply } => {
                        let response = match current_stage {
                            Some(ref stage) => {
                                catch_unwind(AssertUnwindSafe(|| stage_variant_sets(stage)))
                                    .unwrap_or_else(panic_reply)
                            }
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                    StageRequest::GetManifest { time, reply } => {
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                if manifest_skeleton.is_none() {
                                    manifest_skeleton = Some(ManifestSkeleton::build(
                                        stage,
                                        &mut resolve_memo.mtlx,
                                    )?);
                                }
                                let skeleton = manifest_skeleton
                                    .as_ref()
                                    .ok_or_else(|| "manifest skeleton build failed".to_string())?;
                                transform_memo.reserve(time, skeleton.facts.len());
                                let mut ctx = WalkCtx::new(
                                    &mut transform_memo,
                                    &mut xform_queries,
                                    &mut resolve_memo.mtlx,
                                );
                                render_children(
                                    skeleton,
                                    &skeleton.root_children,
                                    time,
                                    false,
                                    &mut ctx,
                                )
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                    StageRequest::GetAudioSources { reply } => {
                        let response = match current_stage {
                            Some(ref stage) => {
                                catch_unwind(AssertUnwindSafe(|| serialize_audio_sources(stage)))
                                    .unwrap_or_else(panic_reply)
                            }
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                    StageRequest::GetAnimatedManifest { time, reply } => {
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                if manifest_skeleton.is_none() {
                                    manifest_skeleton = Some(ManifestSkeleton::build(
                                        stage,
                                        &mut resolve_memo.mtlx,
                                    )?);
                                }
                                let skeleton = manifest_skeleton
                                    .as_ref()
                                    .ok_or_else(|| "manifest skeleton build failed".to_string())?;
                                transform_memo.reserve(time, skeleton.facts.len());
                                let mut ctx = WalkCtx::new(
                                    &mut transform_memo,
                                    &mut xform_queries,
                                    &mut resolve_memo.mtlx,
                                );
                                delta_children(
                                    skeleton,
                                    &skeleton.root_children,
                                    time,
                                    false,
                                    &mut ctx,
                                    false,
                                    false,
                                )
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                    StageRequest::GetTimeCodes { reply } => {
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                if manifest_skeleton.is_none() {
                                    manifest_skeleton = Some(ManifestSkeleton::build(
                                        stage,
                                        &mut resolve_memo.mtlx,
                                    )?);
                                }
                                Ok(manifest_skeleton
                                    .as_ref()
                                    .map(|skeleton| skeleton.time_codes.clone())
                                    .unwrap_or_default())
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                        // A codes fetch is the batch's first turn: stamping it
                        // covers the gap before the first pose request.
                        last_pose_at = Some(Instant::now());
                    }
                    StageRequest::GetGeometry { path, time, reply } => {
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                geometry_bytes(
                                    stage,
                                    &mut mesh_cache,
                                    &mut resolve_memo,
                                    &mut skel_cache,
                                    &path,
                                    time,
                                )
                                .map(|packed| packed.to_vec())
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                    StageRequest::GetGeometryBatch { paths, time, reply } => {
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                let slots = paths
                                    .iter()
                                    .map(|path| {
                                        geometry_bytes(
                                            stage,
                                            &mut mesh_cache,
                                            &mut resolve_memo,
                                            &mut skel_cache,
                                            path,
                                            time,
                                        )
                                    })
                                    .collect();
                                Ok(frame_batch(slots))
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                    StageRequest::GetAnimatedPose { time, reply } => {
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                pose_frame_bytes(
                                    stage,
                                    &mut mesh_cache,
                                    &mut pose_frames,
                                    &mut resolve_memo,
                                    &mut skel_cache,
                                    &mut transform_memo,
                                    &mut xform_queries,
                                    &mut manifest_skeleton,
                                    time,
                                )
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                        last_pose_at = Some(Instant::now());
                    }
                    StageRequest::GetWarmupProgress { reply } => {
                        let response = match current_stage {
                            Some(_) => Ok(warm
                                .as_ref()
                                .map(|(codes, cursor, _)| (*cursor, codes.len()))
                                .unwrap_or((0, 0))),
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                    StageRequest::SetWarmupEnabled { enabled, reply } => {
                        warmup_enabled = enabled;
                        if !enabled {
                            // A warm frame or mesh the probe did not ask for would
                            // make its "cold" pass partly warm: drop them with the
                            // queue.
                            warm = None;
                            mesh_cache.clear();
                            pose_frames.clear();
                            transform_memo.clear();
                            xform_queries.clear();
                            skel_cache.clear();
                        }
                        let _ = reply.send(Ok(()));
                    }
                    StageRequest::GetMaterial { path, reply } => {
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                resolved_material_info(stage, &mut resolve_memo, &path)
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                    StageRequest::GetMaterialBatch { paths, reply } => {
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                let slots = paths
                                    .iter()
                                    .map(|path| {
                                        resolved_material_info(stage, &mut resolve_memo, path)
                                            .and_then(|info| {
                                                serde_json::to_vec(&info).map_err(|e| {
                                                    format!("material serialize failed: {}", e)
                                                })
                                            })
                                    })
                                    .collect();
                                Ok(frame_batch(slots))
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                    StageRequest::GetLights { reply } => {
                        let response = match current_stage {
                            // shortcut: read at the default time only, so an
                            // animated light attribute never follows playback;
                            // upgrade to a per-time read if an asset demands it
                            Some(ref stage) => {
                                catch_unwind(AssertUnwindSafe(|| Ok(stage_lights(stage, None))))
                                    .unwrap_or_else(panic_reply)
                            }
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                    StageRequest::GetCameras { reply } => {
                        let response = match current_stage {
                            // shortcut: read at the default time only, so an
                            // animated camera attribute never follows playback;
                            // upgrade to a per-time read if an asset demands it
                            Some(ref stage) => {
                                catch_unwind(AssertUnwindSafe(|| Ok(stage_cameras(stage, None))))
                                    .unwrap_or_else(panic_reply)
                            }
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                    StageRequest::SetValue {
                        path,
                        name,
                        value,
                        time,
                        reply,
                    } => {
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                author_attribute_value(stage, &path, &name, &value, time)
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        if response.is_ok() {
                            if let (Some(ref stage), Some(ref replay)) =
                                (&current_stage, &current_replay)
                            {
                                // Decided before the warm/cold split so both arms
                                // announce the same path: a prototype-subtree
                                // edit must reach the frontend as a full rebuild.
                                let emitted = edit_emission_path(stage, &path);
                                // The gizmo's hot path: a default-time xform op /
                                // order write cannot change the tree shape or any
                                // time-independent skeleton fact, yet the coarse
                                // clear cost ~700 ms of tree rebuild plus ~3.4 s
                                // of skeleton rebuild per commit (measured, see
                                // .pi/knowledge/gizmo-edit-commit-costs.md).
                                // Only the edited prim's cached static transform
                                // can go stale. Sampled writes and every other
                                // mutation keep the coarse clear.
                                let warm_xform = time.is_none()
                                    && (name == "xformOpOrder" || name.starts_with("xformOp:"));
                                record_user_mutation(
                                    replay,
                                    &mut undo_journal,
                                    &mut redo_stack,
                                    &mut dirty_ledger,
                                    stage.edit_target().layer_identifier(),
                                    &path,
                                    warm_xform,
                                );
                                if warm_xform {
                                    warm_xform_keep(
                                        &sink,
                                        &mut mesh_cache,
                                        &mut pose_frames,
                                        &mut manifest_skeleton,
                                        &mut resolve_memo,
                                        &mut skel_cache,
                                        &mut transform_memo,
                                        &mut xform_queries,
                                        &mut warm,
                                        &emitted,
                                    );
                                } else {
                                    after_mutation(
                                        &sink,
                                        &mut mesh_cache,
                                        &mut pose_frames,
                                        &mut manifest_skeleton,
                                        &mut stage_tree,
                                        &mut resolve_memo,
                                        &mut skel_cache,
                                        &mut transform_memo,
                                        &mut xform_queries,
                                        &mut warm,
                                        &emitted,
                                    );
                                }
                            }
                        }
                        let _ = reply.send(response);
                    }
                    StageRequest::SetValues {
                        path,
                        writes,
                        clear_names,
                        reply,
                    } => {
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                author_attribute_values(stage, &path, &writes, &clear_names)
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        if response.is_ok() {
                            if let (Some(ref stage), Some(ref replay)) =
                                (&current_stage, &current_replay)
                            {
                                let emitted = edit_emission_path(stage, &path);
                                // The same keep the single write earns, decided over
                                // the whole batch: one sampled or non-xform write
                                // takes the coarse clear.
                                let warm_xform = clear_names.is_empty()
                                    && writes.iter().all(|write| {
                                        write.time.is_none()
                                            && (write.name == "xformOpOrder"
                                                || write.name.starts_with("xformOp:"))
                                    });
                                record_user_mutation(
                                    replay,
                                    &mut undo_journal,
                                    &mut redo_stack,
                                    &mut dirty_ledger,
                                    stage.edit_target().layer_identifier(),
                                    &path,
                                    warm_xform,
                                );
                                if warm_xform {
                                    warm_xform_keep(
                                        &sink,
                                        &mut mesh_cache,
                                        &mut pose_frames,
                                        &mut manifest_skeleton,
                                        &mut resolve_memo,
                                        &mut skel_cache,
                                        &mut transform_memo,
                                        &mut xform_queries,
                                        &mut warm,
                                        &emitted,
                                    );
                                } else {
                                    after_mutation(
                                        &sink,
                                        &mut mesh_cache,
                                        &mut pose_frames,
                                        &mut manifest_skeleton,
                                        &mut stage_tree,
                                        &mut resolve_memo,
                                        &mut skel_cache,
                                        &mut transform_memo,
                                        &mut xform_queries,
                                        &mut warm,
                                        &emitted,
                                    );
                                }
                            }
                        }
                        let _ = reply.send(response);
                    }
                    StageRequest::SetValuesBatch { items, reply } => {
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                author_attribute_values_batch(stage, &items)
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        if response.is_ok() {
                            if let (Some(ref stage), Some(ref replay)) =
                                (&current_stage, &current_replay)
                            {
                                let mut paths: Vec<String> = Vec::new();
                                for item in &items {
                                    if !paths.contains(&item.path) {
                                        paths.push(item.path.clone());
                                    }
                                }
                                // The same keep the single write earns, decided
                                // over the whole batch: one sampled, cleared or
                                // non-xform write takes the coarse clear.
                                let warm_xform = items.iter().all(|item| {
                                    item.clear_names.is_empty()
                                        && item.writes.iter().all(|write| {
                                            write.time.is_none()
                                                && is_transform_attribute_name(&write.name)
                                        })
                                });
                                record_user_mutation_paths(
                                    replay,
                                    &mut undo_journal,
                                    &mut redo_stack,
                                    &mut dirty_ledger,
                                    stage.edit_target().layer_identifier(),
                                    &paths,
                                    warm_xform,
                                );
                                for path in &paths {
                                    let emitted = edit_emission_path(stage, path);
                                    if warm_xform {
                                        warm_xform_keep(
                                            &sink,
                                            &mut mesh_cache,
                                            &mut pose_frames,
                                            &mut manifest_skeleton,
                                            &mut resolve_memo,
                                            &mut skel_cache,
                                            &mut transform_memo,
                                            &mut xform_queries,
                                            &mut warm,
                                            &emitted,
                                        );
                                    } else {
                                        after_mutation(
                                            &sink,
                                            &mut mesh_cache,
                                            &mut pose_frames,
                                            &mut manifest_skeleton,
                                            &mut stage_tree,
                                            &mut resolve_memo,
                                            &mut skel_cache,
                                            &mut transform_memo,
                                            &mut xform_queries,
                                            &mut warm,
                                            &emitted,
                                        );
                                    }
                                }
                            }
                        }
                        let _ = reply.send(response);
                    }
                    StageRequest::SetMetadata {
                        path,
                        key,
                        value,
                        reply,
                    } => {
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                author_prim_metadata(stage, &path, &key, &value)
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        if response.is_ok() {
                            if let (Some(ref stage), Some(ref replay)) =
                                (&current_stage, &current_replay)
                            {
                                record_user_mutation(
                                    replay,
                                    &mut undo_journal,
                                    &mut redo_stack,
                                    &mut dirty_ledger,
                                    stage.edit_target().layer_identifier(),
                                    &path,
                                    false,
                                );
                                after_mutation(
                                    &sink,
                                    &mut mesh_cache,
                                    &mut pose_frames,
                                    &mut manifest_skeleton,
                                    &mut stage_tree,
                                    &mut resolve_memo,
                                    &mut skel_cache,
                                    &mut transform_memo,
                                    &mut xform_queries,
                                    &mut warm,
                                    &path,
                                );
                            }
                        }
                        let _ = reply.send(response);
                    }
                    StageRequest::SetVariantSelection {
                        path,
                        variant_set,
                        selection,
                        reply,
                    } => {
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                author_variant_selection(
                                    stage,
                                    &path,
                                    &variant_set,
                                    selection.as_deref(),
                                )
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        if response.is_ok() {
                            if let (Some(ref stage), Some(ref replay)) =
                                (&current_stage, &current_replay)
                            {
                                // A variant switch recomposes the prim's subtree
                                // (children, bindings, materials), so announce the
                                // edited prim for the event and its journal entry
                                // (undo/redo emit it the same way); the prototype
                                // guard still falls back to "/".
                                let emitted = edit_emission_path(stage, &path);
                                record_user_mutation(
                                    replay,
                                    &mut undo_journal,
                                    &mut redo_stack,
                                    &mut dirty_ledger,
                                    stage.edit_target().layer_identifier(),
                                    &emitted,
                                    false,
                                );
                                after_mutation(
                                    &sink,
                                    &mut mesh_cache,
                                    &mut pose_frames,
                                    &mut manifest_skeleton,
                                    &mut stage_tree,
                                    &mut resolve_memo,
                                    &mut skel_cache,
                                    &mut transform_memo,
                                    &mut xform_queries,
                                    &mut warm,
                                    &emitted,
                                );
                            }
                        }
                        let _ = reply.send(response);
                    }
                    StageRequest::SetPrimTexture {
                        path,
                        texture,
                        reply,
                    } => {
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                author_prim_texture(stage, &path, texture.as_deref())
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        if matches!(response, Ok(true)) {
                            if let (Some(ref stage), Some(ref replay)) =
                                (&current_stage, &current_replay)
                            {
                                record_user_mutation(
                                    replay,
                                    &mut undo_journal,
                                    &mut redo_stack,
                                    &mut dirty_ledger,
                                    stage.edit_target().layer_identifier(),
                                    &path,
                                    false,
                                );
                                after_mutation(
                                    &sink,
                                    &mut mesh_cache,
                                    &mut pose_frames,
                                    &mut manifest_skeleton,
                                    &mut stage_tree,
                                    &mut resolve_memo,
                                    &mut skel_cache,
                                    &mut transform_memo,
                                    &mut xform_queries,
                                    &mut warm,
                                    &path,
                                );
                            }
                        }
                        let _ = reply.send(response.map(|_| ()));
                    }
                    StageRequest::GetEditTarget { reply } => {
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                edit_target_info(stage, stage_is_usdz)
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                    StageRequest::SetEditTarget { identifier, reply } => {
                        // Switching the target changes where FUTURE edits land;
                        // composition is untouched, so no caches clear and no
                        // usd-stage-changed fires.
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                switch_edit_target(stage, identifier.as_deref())
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                    StageRequest::ListDirtyLayers { reply } => {
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                dirty_layers_info(stage, &dirty_ledger.dirty())
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                    StageRequest::SaveLayers { requests, reply } => {
                        // Saving writes copies through Layer::export: the layer's
                        // identifier is unchanged, composition is unchanged, so
                        // no caches clear and usd-stage-changed is NOT emitted.
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                let requests = canonical_layer_requests(stage, requests);
                                save_requested_layers(
                                    stage,
                                    stage_is_usdz,
                                    &requests,
                                    &mut |identifier| dirty_ledger.record_saved(identifier),
                                )?;
                                Ok(())
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                    StageRequest::SaveStageAsUsdz { path, reply } => {
                        // A usdz export writes a NEW archive from the composed
                        // stage; the open stage's composition is untouched, so no
                        // caches clear, no layer goes clean, and
                        // usd-stage-changed is NOT emitted.
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                export_stage_as_usdz(stage, stage_source_usdz.as_deref(), &path)
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                    StageRequest::Undo { reply } => {
                        let response = match (&current_stage, &current_replay) {
                            (Some(undo_stage), Some(_)) => catch_unwind(AssertUnwindSafe(|| {
                                undo_stage
                                    .undo()
                                    .map_err(|e| format!("failed to undo: {}", e))
                            }))
                            .unwrap_or_else(panic_reply),
                            _ => Err("no stage open".to_string()),
                        };
                        if response == Ok(true) {
                            if let (Some(_), Some(replay)) = (&current_stage, &current_replay) {
                                // The undo's own commit reached the ReplayStage's
                                // sink too (only the UndoStage suspends recording
                                // during its replay); the revert diffs it logged
                                // re-derive from the journal's forward ones, so
                                // drain and drop.
                                let _ = replay.diff();
                                replay.clear();
                            }
                            match undo_journal.pop_back() {
                                Some(entry) => {
                                    dirty_ledger.record_undo(&entry.layer);
                                    let paths = entry.paths.clone();
                                    let warm_xform = entry.warm_xform;
                                    redo_stack.push(entry);
                                    // Reverting a default-time xform write is the
                                    // same edit in reverse: the warm keep holds
                                    // (undo used to pay the coarse clear too).
                                    for path in &paths {
                                        if warm_xform {
                                            warm_xform_keep(
                                                &sink,
                                                &mut mesh_cache,
                                                &mut pose_frames,
                                                &mut manifest_skeleton,
                                                &mut resolve_memo,
                                                &mut skel_cache,
                                                &mut transform_memo,
                                                &mut xform_queries,
                                                &mut warm,
                                                path,
                                            );
                                        } else {
                                            after_mutation(
                                                &sink,
                                                &mut mesh_cache,
                                                &mut pose_frames,
                                                &mut manifest_skeleton,
                                                &mut stage_tree,
                                                &mut resolve_memo,
                                                &mut skel_cache,
                                                &mut transform_memo,
                                                &mut xform_queries,
                                                &mut warm,
                                                path,
                                            );
                                        }
                                    }
                                }
                                None => {
                                    // The UndoStage reverted a transaction the
                                    // journal does not know (an asymmetric
                                    // commit); refresh coarsely rather than
                                    // leave stale caches.
                                    log::warn!("undo journal desync — emitting a root refresh");
                                    after_mutation(
                                        &sink,
                                        &mut mesh_cache,
                                        &mut pose_frames,
                                        &mut manifest_skeleton,
                                        &mut stage_tree,
                                        &mut resolve_memo,
                                        &mut skel_cache,
                                        &mut transform_memo,
                                        &mut xform_queries,
                                        &mut warm,
                                        "/",
                                    );
                                }
                            }
                        }
                        let _ = reply.send(response);
                    }
                    StageRequest::Redo { reply } => {
                        let response = match (&current_stage, &current_replay) {
                            (Some(_), Some(_)) if redo_stack.is_empty() => Ok(false),
                            (Some(stage), Some(replay)) => {
                                // Pop first; a failed or panicking apply pushes
                                // the entry back so it stays redoable. One entry
                                // never spans more than its single target layer,
                                // so a failed redo applies nothing (atomic).
                                let Some(entry) = redo_stack.pop() else {
                                    let _ = reply.send(Ok(false));
                                    continue;
                                };
                                let layer = entry.layer.clone();
                                let diffs = entry.diffs.clone();
                                let result = catch_unwind(AssertUnwindSafe(|| {
                                    for diff in &diffs {
                                        stage
                                            .apply_diff(diff, ApplyMode::ExactLayer(&layer))
                                            .map_err(|e| {
                                                format!(
                                                    "failed to redo {}: {}",
                                                    entry.paths.join(", "),
                                                    e
                                                )
                                            })?;
                                    }
                                    Ok(true)
                                }))
                                .unwrap_or_else(panic_reply);
                                if result == Ok(true) {
                                    // The re-applied edit's commit re-entered both
                                    // recorders: the UndoStage holds it as a
                                    // fresh undo entry and the journal mirrors
                                    // that exactly.
                                    let _ = replay.diff();
                                    replay.clear();
                                    dirty_ledger.record_mutation(&entry.layer);
                                    let paths = entry.paths.clone();
                                    let warm_xform = entry.warm_xform;
                                    push_bounded(&mut undo_journal, entry);
                                    // Re-applying a default-time xform write keeps
                                    // the warm caches, like the write itself.
                                    for path in &paths {
                                        if warm_xform {
                                            warm_xform_keep(
                                                &sink,
                                                &mut mesh_cache,
                                                &mut pose_frames,
                                                &mut manifest_skeleton,
                                                &mut resolve_memo,
                                                &mut skel_cache,
                                                &mut transform_memo,
                                                &mut xform_queries,
                                                &mut warm,
                                                path,
                                            );
                                        } else {
                                            after_mutation(
                                                &sink,
                                                &mut mesh_cache,
                                                &mut pose_frames,
                                                &mut manifest_skeleton,
                                                &mut stage_tree,
                                                &mut resolve_memo,
                                                &mut skel_cache,
                                                &mut transform_memo,
                                                &mut xform_queries,
                                                &mut warm,
                                                path,
                                            );
                                        }
                                    }
                                } else {
                                    redo_stack.push(entry);
                                }
                                result
                            }
                            _ => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                    StageRequest::GetUndoState { reply } => {
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                Ok(UndoState {
                                    can_undo: stage.can_undo(),
                                    can_redo: !redo_stack.is_empty(),
                                })
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                    StageRequest::ExportLayerText { identifier, reply } => {
                        // A pure read: no caches clear, no event fires.
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                export_layer_text_impl(stage, &identifier)
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                    StageRequest::ImportLayerText {
                        identifier,
                        text,
                        reply,
                    } => {
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                import_layer_text_impl(stage, &identifier, &text)
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        if let Ok(imported_layer) = &response {
                            if let Some(ref replay) = &current_replay {
                                // The same post-mutation bookkeeping as the other
                                // arms, with the layer the import named (an import
                                // is not necessarily the edit target) and the root
                                // path (a layer-content replacement can reshape
                                // the whole composed tree).
                                record_user_mutation(
                                    replay,
                                    &mut undo_journal,
                                    &mut redo_stack,
                                    &mut dirty_ledger,
                                    imported_layer,
                                    "/",
                                    false,
                                );
                                after_mutation(
                                    &sink,
                                    &mut mesh_cache,
                                    &mut pose_frames,
                                    &mut manifest_skeleton,
                                    &mut stage_tree,
                                    &mut resolve_memo,
                                    &mut skel_cache,
                                    &mut transform_memo,
                                    &mut xform_queries,
                                    &mut warm,
                                    "/",
                                );
                            }
                        }
                        // The command's contract is Result<(), String>: the
                        // canonical layer id the bookkeeping needed stays here.
                        let response = response.map(|_| ());
                        let _ = reply.send(response);
                    }
                    StageRequest::ListStageLayers { reply } => {
                        // A pure read: no caches clear, no event fires.
                        let response = match current_stage {
                            Some(ref stage) => {
                                catch_unwind(AssertUnwindSafe(|| stage_layers_info(stage)))
                                    .unwrap_or_else(panic_reply)
                            }
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                    StageRequest::Shutdown { reply } => {
                        // The owner's own cleanup: the session layer file this
                        // open wrote and the extraction dir it recorded. The
                        // stage drops when the loop below breaks and the
                        // thread's state falls away with it.
                        if let Some(path) = session_path.take() {
                            if let Err(e) = fs::remove_file(&path) {
                                log::warn!(
                                    "could not remove the session layer {}: {}",
                                    path.display(),
                                    e
                                );
                            }
                        }
                        if let Some(dir) = extraction_dir.take() {
                            if let Err(e) = fs::remove_dir_all(&dir) {
                                log::warn!(
                                    "could not remove the extraction dir {}: {}",
                                    dir.display(),
                                    e
                                );
                            }
                        }
                        let _ = reply.send(Ok(()));
                        break;
                    }
                    StageRequest::GetSummary { reply } => {
                        let response = match current_stage {
                            Some(ref stage) => catch_unwind(AssertUnwindSafe(|| {
                                Ok(StageSummary {
                                    stage_id,
                                    root_identifier: display_path(stage.root_layer().identifier()),
                                    dirty_count: dirty_ledger.dirty().len() as u32,
                                })
                            }))
                            .unwrap_or_else(panic_reply),
                            None => Err("no stage open".to_string()),
                        };
                        let _ = reply.send(response);
                    }
                }
            }
        });
    if let Err(err) = spawned {
        log::error!("stage owner {stage_id} did not spawn: {err}");
    }
}
