use super::actor::StageChangeSink;
use super::caches::{MeshCache, PoseFrameCache, TransformMemo, XformQueries};
use super::manifest::ManifestSkeleton;
use super::resolve::ResolveMemo;
use super::tree::PrimNode;
use super::warmup::Warmup;
use crate::skinning::SkelCache;
use openusd::usd::{Diff, ReplayStage};
use std::collections::VecDeque;

/// The undo depth both sides agree on: the UndoStage's own bound (its
/// default capacity) — beyond it the oldest transaction becomes permanent,
/// and the owner journal mirrors the same eviction.
pub(crate) const UNDO_DEPTH: usize = 128;

/// One user mutation as the undo system sees it: the edit-target layer it
/// was authored on, the ReplayStage forward diffs that reproduce it (the
/// redo journal), and the composed prim paths it touched (the
/// usd-stage-changed emission on undo/redo — the same paths the original
/// mutation arm emitted).
pub(crate) struct MutationEntry {
    pub(crate) layer: String,
    pub(crate) diffs: Vec<Diff>,
    pub(crate) paths: Vec<String>,
    // The mutation was a default-time xform op / order write, so reverting it
    // (undo) or re-applying it (redo) cannot reshape the tree or falsify a
    // sibling skeleton fact — the undo/redo arms keep the warm caches, as the
    // SetValue arm did when it recorded the entry.
    pub(crate) warm_xform: bool,
}

/// Per-layer unsaved-edit bookkeeping: `applied` counts the mutations
/// currently applied to the layer (mutations minus undones, plus redones);
/// `saved` is the applied count at the last save. A layer is dirty exactly
/// when the two differ, which is what makes undo restore dirty state
/// coherently: undoing back to the saved content cleans the layer, undoing
/// past the save point re-dirties it. Entries persist while clean (the
/// counts are still needed for later undos).
pub(crate) struct LayerLedger {
    entries: Vec<LayerCounts>,
}

struct LayerCounts {
    identifier: String,
    applied: usize,
    saved: usize,
}

impl LayerLedger {
    pub(crate) fn new() -> Self {
        LayerLedger {
            entries: Vec::new(),
        }
    }

    pub(crate) fn clear(&mut self) {
        self.entries.clear();
    }

    fn counts_of(&mut self, identifier: &str) -> &mut LayerCounts {
        if let Some(index) = self
            .entries
            .iter()
            .position(|entry| entry.identifier == identifier)
        {
            return &mut self.entries[index];
        }
        let index = self.entries.len();
        self.entries.push(LayerCounts {
            identifier: identifier.to_owned(),
            applied: 0,
            saved: 0,
        });
        &mut self.entries[index]
    }

    /// A mutation (or redo) applied one more unsaved change to the layer.
    pub(crate) fn record_mutation(&mut self, identifier: &str) {
        self.counts_of(identifier).applied += 1;
    }

    /// An undo reverted the newest applied change on the layer.
    pub(crate) fn record_undo(&mut self, identifier: &str) {
        let counts = self.counts_of(identifier);
        counts.applied = counts.applied.saturating_sub(1);
    }

    /// A successful save persisted exactly the currently applied changes.
    pub(crate) fn record_saved(&mut self, identifier: &str) {
        let counts = self.counts_of(identifier);
        counts.saved = counts.applied;
    }

    /// The layers with applied changes the files on disk lack, in
    /// first-edit order.
    pub(crate) fn dirty(&self) -> Vec<String> {
        self.entries
            .iter()
            .filter(|entry| entry.applied != entry.saved)
            .map(|entry| entry.identifier.clone())
            .collect()
    }
}

/// Post-success bookkeeping every mutation arm shares: the coarse cache
/// clears (tessellations, manifest skeleton, prim tree, resolve memo, xform
/// queries) and the `usd-stage-changed` emission for the edited path. The
/// dirty mark and the undo journal live in `record_user_mutation` (mutation
/// arms) or the undo/redo arms' own ledger updates.
// The arguments are the owner-thread caches this clear must reach; a bundle
// struct would only rename them.
#[allow(clippy::too_many_arguments)]
pub(crate) fn after_mutation(
    sink: &Option<StageChangeSink>,
    mesh_cache: &mut MeshCache,
    pose_frames: &mut PoseFrameCache,
    manifest_skeleton: &mut Option<ManifestSkeleton>,
    stage_tree: &mut Option<Vec<PrimNode>>,
    resolve_memo: &mut ResolveMemo,
    skel: &mut SkelCache,
    transforms: &mut TransformMemo,
    xform_queries: &mut XformQueries,
    warm: &mut Warmup,
    path: &str,
) {
    // shortcut: coarse clear — any edit invalidates every cached
    // tessellation; per-path eviction when edits grow edit-target awareness
    mesh_cache.clear();
    // Assembled frames embed that geometry and the edit's transforms: every
    // one of them may be stale, and serving a pre-edit pose is the one thing
    // this cache must never do.
    pose_frames.clear();
    // shortcut: coarse clear — any edit can change composed
    // types/purpose/bindings, so the whole manifest skeleton rebuilds;
    // fine until edits become frequent
    *manifest_skeleton = None;
    // The tree may change shape too (variant switches, authored children).
    *stage_tree = None;
    resolve_memo.clear();
    // The skel queries snapshot the bindings and skeletons they were built
    // from, so the edit may have falsified any of them.
    skel.clear();
    transforms.clear();
    // The per-op declaration checks are built once per stack, so a
    // declared-type change without an order change only shows on a rebuild.
    xform_queries.clear();
    // The caches this queue fills are gone: re-warm from the first code.
    *warm = None;
    emit_stage_changed(sink, path);
}

/// The `usd-stage-changed` emission `after_mutation` ends with, split out so
/// the warm path (a kept tree and skeleton) still announces the edit.
fn emit_stage_changed(sink: &Option<StageChangeSink>, path: &str) {
    if let Some(sink) = sink {
        let edited = path.to_string();
        sink(std::slice::from_ref(&edited));
    }
}

/// The caches a default-time xform edit (and its undo/redo) can keep: the
/// prim tree holds no transform-derived field and no other prim's skeleton
/// facts depend on this one's matrix, so only the edited prim's cached static
/// transform goes, together with the transform-dependent tessellations and the
/// path resolutions. The xform queries go too: a stack's per-op declaration
/// checks are built once, so a declared-type change without an order change
/// would stay stale.
// The arguments are the owner-thread caches this keep must reach; a bundle
// struct would only rename them.
#[allow(clippy::too_many_arguments)]
pub(crate) fn warm_xform_keep(
    sink: &Option<StageChangeSink>,
    mesh_cache: &mut MeshCache,
    pose_frames: &mut PoseFrameCache,
    manifest_skeleton: &mut Option<ManifestSkeleton>,
    resolve_memo: &mut ResolveMemo,
    skel: &mut SkelCache,
    transforms: &mut TransformMemo,
    xform_queries: &mut XformQueries,
    warm: &mut Warmup,
    path: &str,
) {
    // shortcut: coarse clear — tessellation may bake transform-dependent
    // skinning
    mesh_cache.clear();
    // The frames embed those tessellations and the edited prim's matrix, so
    // the same coarse clear applies.
    pose_frames.clear();
    invalidate_skeleton_transform(manifest_skeleton, path);
    resolve_memo.clear();
    // shortcut: coarse clear — an xform write does not move a binding or a
    // skeleton's structure, but it costs one SkelRoot walk per rig to keep
    // this cache from ever answering a stale query; revisit if gizmo drags
    // show the walk.
    skel.clear();
    // The memo holds the pre-edit matrix for exactly the time codes the write
    // changed, and it cannot tell an animated comp from a static one, so the
    // whole map goes: serving a pre-edit pose after a gizmo commit, an undo
    // or a redo is the one thing this cache must never do.
    transforms.clear();
    // The per-op declaration checks are built once per stack, so a
    // declared-type change without an order change only shows on a rebuild.
    xform_queries.clear();
    // The frames and tessellations this queue filled are gone: re-warm from the
    // first code under the kept skeleton.
    *warm = None;
    emit_stage_changed(sink, path);
}

/// Undo the one cached fact a default-time xform write can falsify: the edited
/// prim's static local matrix. `None` sends the walks back to the per-call
/// `local_transform`, which reads the live stage. A path the kept facts miss
/// drops the whole skeleton — cold, never wrong.
fn invalidate_skeleton_transform(skeleton: &mut Option<ManifestSkeleton>, path: &str) {
    // take/put so the missing-path arm can clear the holder (a match on
    // `skeleton` would hold it borrowed).
    let Some(mut cached) = skeleton.take() else {
        return;
    };
    if let Some(facts) = cached.facts.get_mut(path) {
        facts.static_transform = None;
        *skeleton = Some(cached);
    }
}

/// Post-commit bookkeeping for one successful user mutation: the forward
/// diffs the ReplayStage recorded become one bounded journal entry (the
/// redo source once undone), the layer the mutation landed on gains one
/// unsaved change in the dirty ledger, and the redo stack dies (a new
/// mutation invalidates it). The layer is explicit because it is not always
/// the edit target — a text import names its own layer. An edit that
/// produced no diff ops authored nothing, so it left no UndoStage entry
/// either — nothing joins the journal (the ledger still counts it, matching
/// the pre-undo behavior of marking the edit target dirty on every
/// successful arm). `warm_xform` rides along so the undo/redo arms can keep
/// the caches the mutation itself kept.
pub(crate) fn record_user_mutation(
    replay: &ReplayStage,
    journal: &mut VecDeque<MutationEntry>,
    redo: &mut Vec<MutationEntry>,
    ledger: &mut LayerLedger,
    layer: &str,
    path: &str,
    warm_xform: bool,
) {
    let paths = [path.to_owned()];
    record_user_mutation_paths(replay, journal, redo, ledger, layer, &paths, warm_xform);
}

/// The multi-path form of `record_user_mutation`: one journal entry records
/// every prim a single transaction touched, so undo/redo revert and announce
/// all of them together.
pub(crate) fn record_user_mutation_paths(
    replay: &ReplayStage,
    journal: &mut VecDeque<MutationEntry>,
    redo: &mut Vec<MutationEntry>,
    ledger: &mut LayerLedger,
    layer: &str,
    paths: &[String],
    warm_xform: bool,
) {
    let diffs = replay.diff();
    replay.clear();
    ledger.record_mutation(layer);
    if diffs.is_empty() {
        return;
    }
    push_bounded(
        journal,
        MutationEntry {
            layer: layer.to_owned(),
            diffs,
            paths: paths.to_vec(),
            warm_xform,
        },
    );
    redo.clear();
}

/// Append one journal entry, evicting the oldest when the bound the
/// UndoStage enforces on its own stack is hit (the evicted edit becomes
/// permanent, exactly as the crate's bounded undo stack treats it).
pub(crate) fn push_bounded(journal: &mut VecDeque<MutationEntry>, entry: MutationEntry) {
    journal.push_back(entry);
    while journal.len() > UNDO_DEPTH {
        journal.pop_front();
    }
}

#[cfg(test)]
mod xform_query_edit_clear_tests {
    use super::super::caches::{new_transform_memo, new_xform_queries};
    use super::*;
    use crate::values::XformQuery;
    use openusd::sdf::ValueTypeName;
    use openusd::usd::Stage;
    use std::sync::Arc;

    // A declared-type change on an op leaves `xformOpOrder` untouched, so the
    // cached stack's `holds` flags cannot see it: only an edit clear that drops
    // the query map does. Both edit seams must drop it.
    fn assert_edit_clear_rebuilds_declared_type_change(warm_xform: bool) {
        let path = format!("{}/tests/fixtures/xforms.usda", env!("CARGO_MANIFEST_DIR"));
        let stage = Stage::open(&path).expect("xforms.usda opens");
        let prim = stage.prim("/World").expect("/World resolvable");
        let key: Arc<str> = Arc::from(prim.path().to_string());
        let mut queries = new_xform_queries();
        queries.insert(key.clone(), XformQuery::new(&prim));
        assert!(queries
            .get_mut(&key)
            .expect("the query was just inserted")
            .local_transform(None)
            .expect("the translate op evaluates")
            .is_some());

        prim.attribute("xformOp:translate")
            .set_type_name(ValueTypeName::find("point3d").expect("point3d is a registered type"))
            .expect("redeclaring the op attribute's type");
        assert!(
            queries
                .get_mut(&key)
                .expect("the query is still cached")
                .local_transform(None)
                .expect("the stale stack evaluates")
                .is_some(),
            "without a clear the cached stack's holds flags hide the redeclaration"
        );

        let mut mesh_cache = MeshCache::new();
        let mut pose_frames = PoseFrameCache::new();
        let mut manifest_skeleton = None;
        let mut stage_tree = None;
        let mut resolve_memo = ResolveMemo::new();
        let mut skel = SkelCache::new();
        let mut transforms = new_transform_memo();
        let mut warm = None;
        if warm_xform {
            warm_xform_keep(
                &None,
                &mut mesh_cache,
                &mut pose_frames,
                &mut manifest_skeleton,
                &mut resolve_memo,
                &mut skel,
                &mut transforms,
                &mut queries,
                &mut warm,
                "/World",
            );
        } else {
            after_mutation(
                &None,
                &mut mesh_cache,
                &mut pose_frames,
                &mut manifest_skeleton,
                &mut stage_tree,
                &mut resolve_memo,
                &mut skel,
                &mut transforms,
                &mut queries,
                &mut warm,
                "/World",
            );
        }
        assert!(
            queries.is_empty(),
            "the edit clear must drop the cached xform query"
        );

        queries.insert(key.clone(), XformQuery::new(&prim));
        assert!(
            queries
                .get_mut(&key)
                .expect("the rebuilt query was inserted")
                .local_transform(None)
                .expect("the rebuilt stack evaluates")
                .is_none(),
            "the rebuilt query must see the declared-type change"
        );
    }

    #[test]
    fn warm_xform_edits_drop_stale_xform_queries() {
        assert_edit_clear_rebuilds_declared_type_change(true);
    }

    #[test]
    fn coarse_edits_drop_stale_xform_queries() {
        assert_edit_clear_rebuilds_declared_type_change(false);
    }
}
