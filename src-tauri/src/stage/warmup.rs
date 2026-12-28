use super::caches::{MeshCache, PoseFrameCache, TransformMemo, XformQueries};
use super::manifest::ManifestSkeleton;
use super::open::panic_message;
use super::resolve::ResolveMemo;
use super::wire::pose_frame_bytes;
use crate::skinning::SkelCache;
use openusd::usd::Stage;
use std::panic::{catch_unwind, AssertUnwindSafe};

/// The idle-gap warmup queue: the authored codes still to pre-evaluate, how
/// many are done, and what the last step cost in cache bytes (the estimate the
/// next step's fit check uses). `None` = nothing queued, which is also what
/// every invalidation site restores — the queue is rebuilt from the manifest
/// skeleton on the next idle gap.
///
/// The queue is the authored code list, never the in-hole grid: playback
/// quantizes its request times onto authored codes, so those are the keys that
/// fill `pose_frames`, and a grid time reached mid-pass warms itself on that
/// pass.
pub(crate) type Warmup = Option<(Vec<f64>, usize, usize)>;

/// How long the owner must have served no pose traffic before an idle gap may
/// warm. Playback's 12-pose batch is 13 owner turns with a queue-empty gap
/// between each, and a gap taken for a warm step (tens of ms per cold code in
/// dev) lands on the next pose: the batch wall then reads as bimodal. A load's
/// codes fetch stamps the timer too (the batch's first turn is one), so an
/// animated stage's warmup starts this long after load instead of immediately.
pub const WARMUP_QUIET_MS: u64 = 150;

/// Whether one more warm step of `charge` bytes fits both caches without
/// evicting. A step that would evict drops the oldest entry, which is the code
/// playback reaches next, so the warmup stops instead of churning what it just
/// warmed. `charge` is the previous step's cost: a stage's meshes are the same
/// size at every code, so one step predicts the next.
fn warm_fits(mesh_cache: &MeshCache, pose_frames: &PoseFrameCache, charge: usize) -> bool {
    mesh_cache.fits(charge) && pose_frames.fits(charge)
}

/// One guarded warm step's outcome: whether a step ran, or the evaluation
/// panicked and the warmup must stop until the next Open.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WarmStep {
    Stepped(bool),
    Poisoned,
}

/// Runs one warm step's evaluation behind a panic guard, mirroring
/// `commands::guard_post_open`. A panic cannot escape the owner thread; it
/// logs and reports `Poisoned` instead.
pub(crate) fn guarded_pass<F: FnOnce() -> bool>(pass: F) -> WarmStep {
    match catch_unwind(AssertUnwindSafe(pass)) {
        Ok(stepped) => WarmStep::Stepped(stepped),
        Err(payload) => {
            log::error!(
                "warmup evaluation panicked: {}",
                panic_message(payload.as_ref())
            );
            WarmStep::Poisoned
        }
    }
}

/// Pre-evaluate the next not-yet-warm authored code, one pose per call so the
/// owner loop can serve a command between any two. Returns whether a step ran
/// (`Stepped(false)` = nothing queued, nothing to queue, or the list is done),
/// which is the caller's signal to block on the queue instead of spinning.
/// A panic during evaluation is caught and reported as `Poisoned`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn warm_one_step(
    stage: Option<&Stage>,
    mesh_cache: &mut MeshCache,
    pose_frames: &mut PoseFrameCache,
    resolve_memo: &mut ResolveMemo,
    skel: &mut SkelCache,
    transforms: &mut TransformMemo,
    xform_queries: &mut XformQueries,
    manifest_skeleton: &mut Option<ManifestSkeleton>,
    warm: &mut Warmup,
) -> WarmStep {
    let Some(stage) = stage else {
        // No stage behind the queue (unloaded, or never opened): the skeleton
        // cannot be built, so blocking is the right move.
        *warm = None;
        return WarmStep::Stepped(false);
    };
    if warm.is_none() {
        // A step must stay one pose. Building the skeleton here would put a
        // full-stage walk inside the first step, and a command arriving
        // mid-build cannot preempt it; warm up only once the request that
        // needs the skeleton anyway has built it.
        let Some(skeleton) = manifest_skeleton.as_ref() else {
            return WarmStep::Stepped(false);
        };
        *warm = Some((skeleton.time_codes.clone(), 0, 0));
    }
    let Some((codes, cursor, charge)) = warm else {
        return WarmStep::Stepped(false);
    };
    if *cursor >= codes.len() {
        return WarmStep::Stepped(false);
    }
    if !warm_fits(mesh_cache, pose_frames, *charge) {
        // The caches are full of frames playback still needs: a further step
        // would evict the oldest one. Done, not stalled — the codes left were
        // never going to fit.
        *cursor = codes.len();
        return WarmStep::Stepped(false);
    }
    let time = codes[*cursor];
    *cursor += 1;
    let before = mesh_cache.charge() + pose_frames.charge();
    guarded_pass(|| {
        let warmed = pose_frame_bytes(
            stage,
            mesh_cache,
            pose_frames,
            resolve_memo,
            skel,
            transforms,
            xform_queries,
            manifest_skeleton,
            Some(time),
        );
        *charge = (mesh_cache.charge() + pose_frames.charge()).saturating_sub(before);
        if let Err(error) = warmed {
            // A code that cannot be evaluated would fail the same way on playback;
            // stop burning idle gaps on it. Not silent: it is the only signal the
            // warmup hit something the walk cannot read.
            log::warn!("warmup stopped at time {}: {}", time, error);
            *cursor = codes.len();
        }
        true
    })
}

#[cfg(test)]
mod warmup_budget_tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn poisoned_pass_reports_poisoned() {
        assert_eq!(
            guarded_pass(|| panic!("evaluation exploded")),
            WarmStep::Poisoned
        );
        assert_eq!(guarded_pass(|| true), WarmStep::Stepped(true));
        assert_eq!(guarded_pass(|| false), WarmStep::Stepped(false));
    }

    fn frame(bytes: usize) -> Arc<[u8]> {
        Arc::from(vec![0u8; bytes])
    }

    // A warm step inserts a code's meshes plus its frame (~40 KiB on the bike).
    // When the next step would not fit, the insert evicts the oldest entry —
    // the code playback reaches next — so the warm step declines instead of
    // churning what it just warmed.
    #[test]
    fn a_full_cache_refuses_the_next_warm_step() {
        let mut mesh = MeshCache::with_limits(100, 8);
        let mut frames = PoseFrameCache::with_limits(100, 8);
        assert!(warm_fits(&mesh, &frames, 0), "empty caches take a step");
        assert!(warm_fits(&mesh, &frames, 40));

        mesh.insert("/Scene/A".to_string(), Some(1.0), frame(70));
        frames.insert(Some(1.0), frame(70));
        assert!(warm_fits(&mesh, &frames, 30), "30 B of headroom fits 30 B");
        assert!(
            !warm_fits(&mesh, &frames, 31),
            "a step that would evict stops the warmup"
        );
        assert_eq!(mesh.len(), 1, "the refused step touched nothing");
        assert_eq!(frames.len(), 1);

        // The entry ceiling binds the same way, where the byte budget would not.
        let mut mesh = MeshCache::with_limits(1 << 20, 2);
        let mut frames = PoseFrameCache::with_limits(1 << 20, 1);
        mesh.insert("/Scene/A".to_string(), Some(1.0), frame(4));
        frames.insert(Some(1.0), frame(4));
        assert!(
            !warm_fits(&mesh, &frames, 4),
            "the frame cache is at its entry ceiling"
        );
        mesh.insert("/Scene/B".to_string(), Some(1.0), frame(4));
        assert!(
            !warm_fits(&mesh, &frames, 4),
            "the mesh cache is at its entry ceiling"
        );
    }
}
