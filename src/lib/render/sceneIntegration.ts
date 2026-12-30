import * as THREE from "three";
import { stageState } from "#lib/stage/stageState.svelte.js";
import {
  renderState,
  advanceStageTime,
  prefetchPoses,
  snapToPlayableTime,
  toPlayheadOffset,
} from "#lib/render/renderState.svelte.js";
import {
  holeQueryTime,
  invalidatePoseBuffer,
  isPrefetchDead,
  poseBufferAnchoredAt,
} from "#lib/render/posePrefetch.js";
import * as frameDiag from "#lib/perf/frameDiag.js";
import { requestShadowUpdate } from "#lib/three/shadowMapUpdate.js";
import type { RendererKit } from "#lib/three/RendererKit.svelte.js";
import { syncAudio } from "./sceneAudio.js";
import { SELECTION_BOX_DEFAULT_HEX } from "./orbitTarget.js";

export { usdLightIntensity } from "#lib/render/lightUnits.js";
export { syncLightRig, sceneLightsActive, syncSceneLights, clearSceneLights } from "./sceneLights.js";
export type { SceneLightSettings } from "./sceneLights.js";
export { syncGraphicsSettings } from "./graphicsSettings.js";
export { getAudioManager, disposeAudioManager, syncAudio } from "./sceneAudio.js";
export { resetLoadedScene, integrateScene, loadRustScene, refreshSceneAfterEdit } from "./sceneLoad.js";

// Renderer-side facade for the page shell: re-exports the scene pipeline
// (sceneLoad), lights, graphics settings and audio modules, and wires the
// selection box and playback driver locally.

// The orange selection boxes, one helper per selected object, replaced wholesale.
// Shared by a hierarchy click and the dev bridge's select_node.
type SelectionTarget = {
  scene: THREE.Scene;
  selectedNode: THREE.Object3D | null;
  selectionHelper: THREE.Box3Helper | null;
  selectionNodes?: THREE.Object3D[];
  selectionHelpers?: THREE.Box3Helper[];
};

export function bindSelectionBoxes(
  viewer: SelectionTarget,
  nodes: THREE.Object3D[],
  primary: THREE.Object3D | null = nodes[0] ?? null,
) {
  requestShadowUpdate();
  const previous = new Set<THREE.Box3Helper>();
  for (const h of viewer.selectionHelpers ?? []) previous.add(h);
  if (viewer.selectionHelper) previous.add(viewer.selectionHelper);
  for (const h of previous) {
    viewer.scene.remove(h);
    if (typeof h.dispose === "function") h.dispose();
  }
  viewer.selectionNodes = [];
  viewer.selectionHelpers = [];
  viewer.selectedNode = null;
  viewer.selectionHelper = null;

  const ordered = [...new Set(primary ? [primary, ...nodes] : nodes)];
  if (ordered.length === 0) return;
  const helpers = ordered.map((node) => {
    // Precise: once per selection, not per frame, and the cached per-geometry
    // box would under-cover a deformed or instanced subtree.
    const box = new THREE.Box3().setFromObject(node, true);
    const helper = new THREE.Box3Helper(box, new THREE.Color(SELECTION_BOX_DEFAULT_HEX)); // Orange highlight
    helper.visible = !box.isEmpty();
    viewer.scene.add(helper);
    return helper;
  });
  const selected = primary ?? ordered[0] ?? null;
  viewer.selectionNodes = ordered;
  viewer.selectionHelpers = helpers;
  viewer.selectedNode = selected;
  viewer.selectionHelper = selected ? (helpers[ordered.indexOf(selected)] ?? null) : null;
}

export function bindSelectionBox(viewer: SelectionTarget, node: THREE.Object3D | null) {
  bindSelectionBoxes(viewer, node ? [node] : [], node);
}

export function syncStageSelectionBoxes(
  viewer: SelectionTarget & { loadedGroup: THREE.Object3D | null },
  paths: string[],
  primaryPath: string | null,
  resolveNode?: (path: string) => THREE.Object3D | null,
): void {
  const resolved = new Map<string, THREE.Object3D | null>();
  const resolve = (path: string): THREE.Object3D | null => {
    if (!resolved.has(path)) {
      resolved.set(
        path,
        resolveNode ? resolveNode(path) : (viewer.loadedGroup?.getObjectByName(path) ?? null),
      );
    }
    return resolved.get(path) ?? null;
  };
  const baseNodes = [...new Set(paths.map(resolve).filter((n): n is THREE.Object3D => n !== null))];
  const primaryNode = primaryPath ? resolve(primaryPath) : null;
  const desiredNodes = [...new Set(primaryNode ? [primaryNode, ...baseNodes] : baseNodes)];
  const expectedSelected = primaryNode ?? desiredNodes[0] ?? null;

  const currentNodes =
    viewer.selectionNodes && viewer.selectionNodes.length > 0
      ? viewer.selectionNodes
      : viewer.selectedNode
        ? [viewer.selectedNode]
        : [];
  const currentHelpers = viewer.selectionHelpers ?? [];
  const currentHelperCount =
    currentHelpers.length > 0 ? currentHelpers.length : viewer.selectionHelper ? 1 : 0;
  const nodesMatch =
    desiredNodes.length === currentNodes.length && desiredNodes.every((n, i) => n === currentNodes[i]);
  const helpersMatch =
    currentHelperCount === desiredNodes.length &&
    (desiredNodes.length === 0
      ? viewer.selectionHelper === null
      : viewer.selectionHelper !== null &&
        (currentHelpers.length === 0 || currentHelpers.includes(viewer.selectionHelper)));
  if (nodesMatch && viewer.selectedNode === expectedSelected && helpersMatch) return;

  bindSelectionBoxes(viewer, desiredNodes, primaryNode);
}

export function syncStageSelectionBox(
  viewer: SelectionTarget & { loadedGroup: THREE.Object3D | null },
  selectedPath: string | null,
  resolveNode?: (path: string) => THREE.Object3D | null,
): void {
  syncStageSelectionBoxes(viewer, selectedPath ? [selectedPath] : [], selectedPath, resolveNode);
}

export function installPlaybackDriver(viewer: RendererKit) {
  // Task 6 playback driver: the render loop advances the stage playhead
  // in USD time codes. The seconds -> time-code rate conversion lives
  // ONLY here and in the exporter (spec §8) — advanceStageTime.
  //
  // The playhead is CONTINUOUS (unsnapped): advancing from the already-
  // snapped time eats sub-code deltas (60 Hz at 30 tcps advances 0.5
  // codes, then snapping pulls back to the same authored code forever).
  // Only the setStageTime query (and the progress display) snaps.
  let continuous: number | null = null;
  let lastEmitted: number | null = null;
  // The last code reported to frameDiag as PRESENTED. A held code presents
  // nothing, so it must not advance this: the stall then shows up as a real
  // inter-pose gap and the held code as dropped.
  let presented: number | null = null;
  viewer.onAdvanceTime = (deltaSeconds: number) => {
    // Derived state, so it is stamped once per tick before any early return:
    // a tick that bails out (loading, degenerate stage) would otherwise keep
    // whatever the last full tick wrote.
    frameDiag.setPrefetchDead(isPrefetchDead());
    // Main-thread stalls (shader compile, GPU upload) pause the render
    // loop, so THREE.Clock hands us the whole stall as one delta — clamp
    // it or the playhead teleports on the first frame after "ready".
    const delta = Math.min(deltaSeconds, 0.1);
    const info = stageState.stageInfo;
    const start = info?.start_time_code ?? 0;
    const end = info?.end_time_code ?? 0;
    if (end <= start) return;
    // Gate autoplay while a load runs: otherwise the frame the scene
    // centers on depends on how long the load took. User scrubs still
    // queue via setStageTime directly.
    if (renderState.status === "loading") return;
    const tcps = info?.time_codes_per_second ?? 24;
    // Resync: any external write of renderState.time (scrub slider, new
    // load, edit refresh) adopts on the next frame so the continuous
    // playhead never diverges from the stage. A hold is NOT an external
    // write: it leaves renderState.time on the last applied code on purpose,
    // so the playhead keeps running ahead of it and the batch in transit
    // stays valid.
    const held = lastEmitted !== null && renderState.heldTime === lastEmitted;
    const resynced = renderState.time !== lastEmitted && !held;
    if (resynced) {
      // Backwards means the playhead is being rewound onto codes it already
      // presented: the harmful form, and the one a legible diag must count.
      const rewound = continuous !== null && renderState.time !== null && renderState.time < continuous;
      continuous = renderState.time ?? start;
      frameDiag.setRate(tcps);
      frameDiag.onPoseResync(rewound);
      // A scrub, load or edit refresh wrote the playhead: the poses looked
      // ahead from the one we just left no longer follow it — unless the
      // window was claimed from exactly this code (the cold-start seed meeting
      // the first play tick), where it does.
      // The window was kept (the seed meeting its own playhead), so nothing
      // was dropped: counting this as an invalidation would make the diag say
      // the window was thrown away when it was not.
      if (!poseBufferAnchoredAt(renderState.time)) {
        frameDiag.onInvalidate("resync");
        invalidatePoseBuffer();
      }
    }
    // advanceStageTime without codes keeps the advanced value continuous
    // (wrap past end, clamp at start); the query snaps and clamps itself.
    continuous = advanceStageTime(continuous ?? start, delta, tcps, start, end);
    const snapped = snapToPlayableTime(continuous, renderState.timeCodes, start, end);
    // Inside a code hole the query time is the playhead's own time on the tcps
    // grid: hole times are wall-clock floats, so unquantized every frame is a
    // new f64 and neither the batch keys nor the backend pose-frame cache can
    // ever repeat. Grid times present real USD poses; nothing is interpolated.
    const next = Math.min(
      Math.max(
        frameDiag.codeIndex(renderState.timeCodes, snapped) < 0
          ? holeQueryTime(snapped, renderState.timeCodes, tcps)
          : snapped,
        start,
      ),
      end,
    );
    // A forward wrap (playback past the end) drops the playhead back to the
    // start while end-of-loop poses are still buffered. They can never be
    // consumed (the playhead already passed them) but they still count as
    // coverage, so the window would never fall below half and prefetch would
    // stay dormant for the rest of the loop pass. A scrub is not a wrap and
    // is already covered by the resync branch above.
    if (!resynced && lastEmitted !== null && next < lastEmitted) {
      frameDiag.onInvalidate("wrap");
      invalidatePoseBuffer("wrap");
      // Claim the post-wrap window from the wrap target BEFORE the step. The
      // step above it would otherwise find nothing buffered and nothing it may
      // wait for, and single-fetch the very pose a batch could carry. The claim
      // still waits the abandoned end-of-loop batch's remaining wall (the one
      // wait a wrap cannot avoid); adoption only frees the guard, so this claim
      // is issued at all and its stale settle cannot release the new guard.
      // Claimed here, not after the step, because the batch has to be on the
      // wire before the step decides whether to hold.
      if (renderState.status === "ready") void prefetchPoses(next, tcps, true);
    }
    viewer.animationProgress = toPlayheadOffset(next, start);
    lastEmitted = next;
    // Where the playhead sits in the authored code list: a park on one code
    // while frames keep ticking narrows the freeze to the codes themselves.
    // -1 = unauthored (the playhead is inside a hole).
    const codeIdx = frameDiag.codeIndex(renderState.timeCodes, next);
    frameDiag.setCodes(
      renderState.timeCodes.length,
      codeIdx < 0
        ? -1
        : codeIdx + 1 < renderState.timeCodes.length
          ? renderState.timeCodes[codeIdx + 1]! - next
          : 0,
    );
    void renderState.setStageTime(next, true);
    syncAudio(viewer, next);
    // After the call: a played hold is already recorded by then, and only the
    // diag waits on it.
    if (next !== presented && renderState.heldTime !== next) {
      frameDiag.onPose(performance.now(), codeIdx);
      presented = next;
    }
    // Look ahead while playing: one background batch of the next K authored
    // codes stays in transit for the whole of playback (any consumed pose
    // re-claims). The frame itself is already stepped above, so a cold buffer
    // costs a wait for that batch, never a stall. Only a live scene looks
    // ahead — a failed load has nothing to fill.
    if (renderState.status === "ready") void prefetchPoses(next, tcps);
  };
}
