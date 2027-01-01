// sceneIntegration tests: the playback driver gate — autoplay must not
// advance the playhead while a scene load is in flight, or the pose the
// scene centers on would depend on how long the load took.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  convertFileSrc: (path: string) => `asset://${path}`,
}));

import * as THREE from "three";
import { EXRLoader } from "three/addons/loaders/EXRLoader.js";
import { invoke } from "@tauri-apps/api/core";
import {
  clearSceneLights,
  disposeAudioManager,
  getAudioManager,
  installPlaybackDriver,
  integrateScene,
  loadRustScene,
  refreshSceneAfterEdit,
  resetLoadedScene,
  sceneLightsActive,
  syncAudio,
  syncGraphicsSettings,
  syncLightRig,
  syncSceneLights,
  type SceneLightSettings,
} from "./sceneIntegration";
import { syncStageSelectionBox } from "./sceneIntegration.js";
import { bindSelectionBox } from "./sceneIntegration.js";
import * as sceneIntegrationNs from "./sceneIntegration.js";
import * as sceneLoadNs from "./sceneLoad.js";
import type { AudioSourceInfo, CameraInfo, LightInfo, PreviewSurface } from "../stage/types";
import { clearUdimAtlases, convertMaterial, type MaterialTextureLoader } from "./materialConverter";
import { loadCachedTexture } from "./textureCache";
import { applyMtlxResolution } from "../materialx/resolve";
import { clearRenderCaches, renderState, prefetchPoses } from "./renderState.svelte";
import { invalidatePoseBuffer, isPrefetchDead, poseCoverage, takePose } from "./posePrefetch";
import * as frameDiag from "../perf/frameDiag";
import { loadOrchestrator } from "../state/loadOrchestrator.svelte";
import { stageState } from "../stage/stageState.svelte";
import { viewerSettings } from "../state/viewerSettings.svelte";
import { consumeShadowUpdate, renderWithShadowUpdate } from "../three/shadowMapUpdate";
import { textureAttachPacer } from "./textureUploadPacer";
import type { RendererKit } from "../three/RendererKit.svelte";
import { encodePoseBatch, encodePoseFrame, emptyPoseBatch } from "./poseFrameFixture";

const mockedInvoke = vi.mocked(invoke);

function viewer(): RendererKit {
  return { animationProgress: 0 } as unknown as RendererKit;
}

// Minimal kit that integrateScene can drive: camera/controls framing plus
// the helpers it recreates.
function integrateKit(): RendererKit {
  return {
    scene: new THREE.Scene(),
    camera: new THREE.PerspectiveCamera(),
    controls: {
      target: new THREE.Vector3(),
      reset: vi.fn(),
      update: vi.fn(),
      saveState: vi.fn(),
    },
    gridHelper: null,
    boxHelper: null,
    dirLight: null,
    showGrid: false,
    showBoundingBox: false,
    selectedNode: null,
    animationProgress: 0,
    pinnedCamera: null,
    sceneEnvBaseIntensity: 1,
  } as unknown as RendererKit;
}

function namedGroup(path: string): { group: THREE.Group; node: THREE.Object3D } {
  const group = new THREE.Group();
  const node = new THREE.Object3D();
  node.name = path;
  group.add(node);
  return { group, node };
}

beforeEach(() => {
  mockedInvoke.mockReset();
  renderState.time = null;
  renderState.status = "idle";
  renderState.timeCodes = [];
  stageState.selectedPath = null;
  consumeShadowUpdate();
  stageState.stageInfo = {
    start_time_code: 0,
    end_time_code: 24,
    time_codes_per_second: 24,
  } as any;
});

describe("installPlaybackDriver", () => {
  it("does not advance time while the render state is loading", () => {
    renderState.time = 0;
    renderState.status = "loading";
    const v = viewer();
    installPlaybackDriver(v);

    v.onAdvanceTime!(0.5);

    expect(renderState.time).toBe(0);
    expect(v.animationProgress).toBe(0);
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("advances normally once the status is ready again", () => {
    renderState.time = 0;
    renderState.status = "ready";
    const v = viewer();
    installPlaybackDriver(v);

    v.onAdvanceTime!(0.05);

    expect(renderState.time).toBeCloseTo(1.2, 10);
    expect(v.animationProgress).toBeCloseTo(1.2, 10);
  });

  it("caps a single huge delta (main-thread stall) at 0.1 s of advance", () => {
    stageState.stageInfo = {
      start_time_code: 0,
      end_time_code: 240,
      time_codes_per_second: 24,
    } as any;
    renderState.time = 0;
    renderState.status = "ready";
    const v = viewer();
    installPlaybackDriver(v);

    // 5 s stall at 24 tcps would be 120 codes unclamped.
    v.onAdvanceTime!(5);

    expect(renderState.time).toBeLessThanOrEqual(0.1 * 24);
  });

  it("still accumulates repeated small deltas normally", () => {
    renderState.time = 0;
    renderState.status = "ready";
    const v = viewer();
    installPlaybackDriver(v);

    for (let i = 0; i < 10; i++) v.onAdvanceTime!(1 / 60);

    expect(renderState.time).toBeCloseTo((10 / 60) * 24, 5);
  });

  it("advances past the first authored code under exact small deltas (stall regression)", () => {
    // Regression: advancing from the ALREADY-SNAPPED time re-snaps to the
    // same authored code every frame — 30 tcps at 60 Hz advances 0.5
    // codes, then snapping eats the sub-code delta, so playback stalls.
    // Real rAF deltas are irregular, which is why this only failed on
    // exact-delta displays.
    renderState.timeCodes = [0, 1, 2, 3, 4, 5, 6, 7, 8];
    stageState.stageInfo = {
      start_time_code: 0,
      end_time_code: 8,
      time_codes_per_second: 30,
    } as any;
    renderState.time = 0;
    renderState.status = "ready";
    const v = viewer();
    installPlaybackDriver(v);

    for (let i = 0; i < 10; i++) v.onAdvanceTime!(1 / 60);

    expect(renderState.time).toBeGreaterThan(1);
  });

  it("records one pose sample per distinct presented code", () => {
    renderState.time = 0;
    renderState.status = "ready";
    const v = viewer();
    installPlaybackDriver(v);
    frameDiag.reset();

    for (let i = 0; i < 10; i++) v.onAdvanceTime!(1 / 60);

    const diag = frameDiag.snapshot();
    // The first tick presents a code, so nine gaps follow it.
    expect(diag.poseN).toBe(9);
    // No authored codes on this fixture: gaps are measurable, drops are not.
    expect(diag.droppedCodes).toBe(0);
    expect(diag.tcps).toBe(24);
  });

  it("counts the authored codes the playhead skipped", () => {
    renderState.timeCodes = Array.from({ length: 25 }, (_, i) => i);
    renderState.time = 0;
    renderState.status = "ready";
    const v = viewer();
    installPlaybackDriver(v);
    frameDiag.reset();

    v.onAdvanceTime!(0); // presents code 0
    v.onAdvanceTime!(2 / 24); // 2 codes later: index 1 never showed

    expect(frameDiag.snapshot().droppedCodes).toBe(1);
  });

  it("does not count a forward scrub as dropped codes", () => {
    renderState.timeCodes = Array.from({ length: 25 }, (_, i) => i);
    renderState.time = 0;
    renderState.status = "ready";
    const v = viewer();
    installPlaybackDriver(v);
    frameDiag.reset();

    v.onAdvanceTime!(0); // presents code 0
    void renderState.setStageTime(10); // simulated scrub
    v.onAdvanceTime!(0); // presents code 10

    expect(frameDiag.snapshot().droppedCodes).toBe(0);
  });

  it("continues from an externally scrubbed time, not a stale playhead", () => {
    // The driver keeps its own continuous playhead; any external write of
    // renderState.time (scrub slider, new load) must be adopted on the
    // very next frame so the two never diverge.
    renderState.time = 0;
    renderState.status = "ready";
    const v = viewer();
    installPlaybackDriver(v);

    v.onAdvanceTime!(1 / 60); // the driver now holds a stale playhead
    void renderState.setStageTime(10); // simulated scrub
    v.onAdvanceTime!(1 / 60);

    expect(renderState.time).toBeGreaterThan(10);
  });
});

// The batch pose response with one empty pose frame per entry: the smallest
// legal payload for the decode.
function poseBatch(count: number): ArrayBuffer {
  const frame = encodePoseFrame([], emptyPoseBatch());
  return encodePoseBatch(Array.from({ length: count }, () => frame));
}

describe("installPlaybackDriver pose prefetch", () => {
  const codes = Array.from({ length: 60 }, (_, i) => i);

  function batchCalls() {
    return mockedInvoke.mock.calls.filter(([cmd]) => cmd === "get_animated_pose_batch");
  }

  // The batch fill lands in microtasks: a macrotask flushes all of them.
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const singlePoseCalls = () => mockedInvoke.mock.calls.filter(([cmd]) => cmd === "get_animated_pose");

  beforeEach(() => {
    invalidatePoseBuffer();
    renderState.timeCodes = codes;
    renderState.time = 0;
    renderState.status = "ready";
    stageState.stageInfo = {
      start_time_code: 0,
      end_time_code: 60,
      time_codes_per_second: 24,
    } as any;
    mockedInvoke.mockImplementation(async (cmd: string, args: any) => {
      if (cmd === "get_animated_pose_batch") return poseBatch(args.times.length);
      throw new Error(`unexpected command: ${cmd}`);
    });
  });

  it("issues one batch for the look-ahead instead of one pose per frame", async () => {
    const v = viewer();
    installPlaybackDriver(v);

    v.onAdvanceTime!(1 / 24); // presents code 1
    await flush(); // the batch lands and fills the buffer
    for (let i = 0; i < 5; i++) v.onAdvanceTime!(1 / 24);

    // No frame paid a single-pose invoke, and the top-up stays one batch in
    // flight: claimed once, no second claim while it is pending.
    expect(mockedInvoke.mock.calls.filter(([cmd]) => cmd === "get_animated_pose")).toHaveLength(0);
    expect(batchCalls()).toHaveLength(2);
    expect(batchCalls()[0]![1]).toEqual({
      stageId: stageState.activeStageId,
      times: codes.slice(2, 2 + 12),
    });
  });

  it("tops up as soon as one pose of the window is consumed", async () => {
    const v = viewer();
    installPlaybackDriver(v);
    v.onAdvanceTime!(1 / 24); // presents code 1: cold look-ahead, one batch
    await flush(); // ...which lands and fills 2..13
    expect(batchCalls()).toHaveLength(1);

    // One pose consumed: the window is one short, so the next frame claims
    // again — the refill margin is no longer shorter than the batch itself,
    // and it asks only for the codes the buffer does not hold.
    takePose(2);
    v.onAdvanceTime!(1 / 24);

    expect(poseCoverage(2)).toBe(11);
    expect(batchCalls()).toHaveLength(2);
    expect(batchCalls()[1]![1]).toEqual({
      stageId: stageState.activeStageId,
      times: codes.slice(14, 14 + 12),
    });

    // The top-up is still in flight: no third claim, however many frames run.
    for (let i = 0; i < 3; i++) v.onAdvanceTime!(1 / 24);
    expect(batchCalls()).toHaveLength(2);
  });

  it("keeps the load's pre-seed through the first play tick", async () => {
    // What the load does: claim the window from the parked playhead.
    await prefetchPoses(0, 24);
    await flush();
    expect(poseCoverage(0)).toBe(12);

    const v = viewer();
    installPlaybackDriver(v);
    mockedInvoke.mockClear();
    v.onAdvanceTime!(1 / 24); // presents code 1 from the seed

    // The first tick resyncs the playhead; that must not drop the seed, or
    // the frame pays a single-pose fetch and the hold deadline bites.
    expect(singlePoseCalls()).toHaveLength(0);
    expect(poseCoverage(1)).toBe(11);
  });

  it("does not count the seed's kept window as an invalidation", async () => {
    await prefetchPoses(0, 24);
    await flush();
    expect(poseCoverage(0)).toBe(12);

    const v = viewer();
    installPlaybackDriver(v);
    frameDiag.reset();
    v.onAdvanceTime!(1 / 24); // resyncs the playhead onto the seed's own code

    // The window was kept, so the counter cannot claim it was dropped: the
    // diag has to tell "thrown away" from "kept" to stay readable.
    const diag = frameDiag.snapshot();
    expect(diag.resyncTotal).toBe(1);
    expect(diag.invalidateResync).toBe(0);
  });

  it("revives the batch path when a failed window's own code is resynced onto", async () => {
    mockedInvoke.mockImplementationOnce(async () => {
      throw new Error("stage busy");
    });
    await prefetchPoses(0, 24); // the load's seed, and it fails
    await flush();
    expect(isPrefetchDead()).toBe(true);

    const v = viewer();
    installPlaybackDriver(v);
    mockedInvoke.mockClear();
    v.onAdvanceTime!(0); // resync onto the failed window's own code

    // The same-code resync is the only cheap epoch bump: if the anchor
    // survives the failure, prefetch stays dead for the session.
    expect(isPrefetchDead()).toBe(false);
    expect(batchCalls()).toHaveLength(1);
  });

  it("still drops a window that was not claimed from the resync target", async () => {
    await prefetchPoses(0, 24);
    await flush();

    const v = viewer();
    installPlaybackDriver(v);
    renderState.time = 30; // an external write: a scrub
    v.onAdvanceTime!(0);

    expect(poseCoverage(30)).toBe(0);
  });

  it("drops the look-ahead when the playhead is written externally", async () => {
    const v = viewer();
    installPlaybackDriver(v);
    v.onAdvanceTime!(1 / 24); // presents code 1
    await flush(); // batch fills 2..13
    expect(poseCoverage(1)).toBe(12);
    expect(batchCalls()).toHaveLength(1);

    renderState.time = 30; // simulated scrub
    v.onAdvanceTime!(0);

    // The pre-scrub window is gone, not merely behind the new playhead: the
    // resync branch drops it before the next batch is even claimed.
    expect(poseCoverage(1)).toBe(0);
    expect(takePose(2)).toBeNull();
    expect(poseCoverage(30)).toBe(0);
    expect(batchCalls()).toHaveLength(2);
    expect(batchCalls()[1]![1]).toEqual({
      stageId: stageState.activeStageId,
      times: codes.slice(31, 31 + 12),
    });
  });

  it("drops the look-ahead on a backwards scrub too", async () => {
    // The resync branch must not care which way the external write went: a
    // rewind leaves the forward window just as unusable as a forward scrub.
    const v = viewer();
    installPlaybackDriver(v);
    renderState.time = 30;
    v.onAdvanceTime!(0); // resyncs to 30 and claims 31..42
    await flush();
    expect(poseCoverage(30)).toBe(12);

    renderState.time = 5; // simulated rewind
    v.onAdvanceTime!(0);

    expect(poseCoverage(30)).toBe(0);
    expect(takePose(31)).toBeNull();
    expect(batchCalls()).toHaveLength(2);
    expect(batchCalls()[1]![1]).toEqual({
      stageId: stageState.activeStageId,
      times: codes.slice(6, 6 + 12),
    });
  });

  it("clears the look-ahead at the loop wrap so prefetch keeps claiming", async () => {
    // Wrapping past the end drops the playhead back to the start while
    // end-of-loop poses are still buffered. They can never be consumed from
    // there but still count as coverage, so with K/2 of them left no batch is
    // ever claimed again and every step pays the single-pose invoke.
    const loop = Array.from({ length: 40 }, (_, i) => i);
    renderState.timeCodes = loop;
    stageState.stageInfo = {
      start_time_code: 0,
      end_time_code: 39,
      time_codes_per_second: 60,
    } as any;
    renderState.time = 33;
    const v = viewer();
    installPlaybackDriver(v);

    v.onAdvanceTime!(0); // presents 33 and claims the clamped tail 34..39
    await flush();
    expect(poseCoverage(33)).toBe(6);

    v.onAdvanceTime!(0.1); // 6 codes: presents 39, skipping the buffered tail
    v.onAdvanceTime!(0.1); // wraps to code 6
    expect(renderState.time).toBe(6);

    expect(poseCoverage(6)).toBe(0);
    expect(batchCalls()).toHaveLength(2);
    // The wrap target is the claim's slot 0: the post-wrap window is claimed
    // from it, before the step, so that frame's own pose is on the wire.
    expect(batchCalls()[1]![1]).toEqual({
      stageId: stageState.activeStageId,
      times: loop.slice(6, 6 + 12),
    });
  });
});

describe("installPlaybackDriver on a held code", () => {
  const codes = Array.from({ length: 60 }, (_, i) => i);
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const singlePoseCalls = () => mockedInvoke.mock.calls.filter(([cmd]) => cmd === "get_animated_pose");

  // The hold needs a loaded group (setStageTime has nothing to hold for
  // without one) and an authored code list; the manifest can stay empty.
  beforeEach(async () => {
    invalidatePoseBuffer();
    renderState.timeCodes = codes;
    stageState.stageInfo = {
      start_time_code: 0,
      end_time_code: 60,
      time_codes_per_second: 24,
    } as any;
    mockedInvoke.mockImplementation(async (cmd: string, args: any) => {
      if (cmd === "get_scene_manifest") return [];
      if (cmd === "get_time_codes") return codes;
      if (cmd === "get_animated_pose") return encodePoseFrame([], emptyPoseBatch());
      if (cmd === "get_animated_pose_batch") return poseBatch(args.times.length);
      throw new Error(`unexpected command: ${cmd}`);
    });
    await renderState.loadRenderScene(0);
    // The load pre-seeds the window; these tests drive the hold a cold buffer
    // takes (after a wrap or a scrub), so start from that state.
    invalidatePoseBuffer();
  });

  // Drives playback to a code the window does not hold, with a refill in
  // transit: the hold. Returns the driver and the release of that refill —
  // a test that aborts early must still release it, or the claim stays in
  // flight for the next test.
  async function playIntoHold() {
    let refills = 0;
    let releaseRefill!: () => void;
    const hanging = new Promise<void>((resolve) => (releaseRefill = resolve));
    mockedInvoke.mockImplementation(async (cmd: string, args: any) => {
      if (cmd === "get_scene_manifest") return [];
      if (cmd === "get_time_codes") return codes;
      if (cmd === "get_animated_pose") return encodePoseFrame([], emptyPoseBatch());
      if (cmd === "get_animated_pose_batch") {
        if (refills++ > 0) await hanging;
        return poseBatch(args.times.length);
      }
      throw new Error(`unexpected command: ${cmd}`);
    });

    const v = viewer();
    installPlaybackDriver(v);
    frameDiag.reset();
    v.onAdvanceTime!(1 / 24); // code 1: one fetch, look-ahead 2..13
    await flush();
    // One frame per code with the step settled in between, as a real rAF
    // gives us: 2..13 come from the window, 14..25 from a refill that hangs.
    for (let code = 2; code <= 13; code++) {
      v.onAdvanceTime!(1 / 24);
      await flush();
    }
    v.onAdvanceTime!(1 / 24); // code 14: a miss, the refill still in transit
    return { v, releaseRefill };
  }

  it("plays through a hold without rewinding or dropping the window", async () => {
    const { v, releaseRefill } = await playIntoHold();
    try {
      expect(renderState.time).toBe(13);
      // The playhead passed the held code instead of rewinding onto it.
      expect(v.animationProgress).toBeCloseTo(14, 10);

      mockedInvoke.mockClear();
      releaseRefill(); // the refill lands into an intact window
      await flush();
      v.onAdvanceTime!(1 / 24); // code 15: served from it
      expect(renderState.time).toBe(15);
      expect(v.animationProgress).toBeCloseTo(15, 10);
      expect(singlePoseCalls()).toHaveLength(0);
    } finally {
      releaseRefill();
      await flush();
    }
  });

  it("records the hold as a pose gap and a skipped code", async () => {
    const { v, releaseRefill } = await playIntoHold();
    try {
      releaseRefill();
      await flush();
      v.onAdvanceTime!(1 / 24); // code 15: the first present after the stall

      const diag = frameDiag.snapshot();
      // The held code never showed, so it counts as skipped.
      expect(diag.droppedCodes).toBe(1);
      // And the stall is in the gap ring: 13 to 15 is one sampled gap.
      expect(diag.poseN).toBe(13);
    } finally {
      releaseRefill();
      await flush();
    }
  });

  it("still resyncs on an external write while a batch is in transit", async () => {
    const v = viewer();
    installPlaybackDriver(v);
    v.onAdvanceTime!(1 / 24); // code 1 and a batch in transit
    await flush();
    expect(poseCoverage(2)).toBe(11);

    renderState.time = 30; // simulated scrub
    v.onAdvanceTime!(0);

    // Adopted, then advanced: the pre-scrub window is gone.
    expect(renderState.time).toBe(30);
    expect(v.animationProgress).toBeCloseTo(30, 10);
    expect(poseCoverage(2)).toBe(0);
  });

  it("counts a resync, and marks the backwards ones as rewinds", () => {
    const v = viewer();
    installPlaybackDriver(v);
    v.onAdvanceTime!(1 / 24); // presents code 1
    frameDiag.reset();

    renderState.time = 30; // forward scrub
    v.onAdvanceTime!(0);
    expect(frameDiag.snapshot().resyncTotal).toBe(1);
    expect(frameDiag.snapshot().rewindTotal).toBe(0);

    // A backwards write re-presents codes the playhead already emitted, which
    // is the form that reads as a freeze: count it apart from a forward jump.
    renderState.time = 5;
    v.onAdvanceTime!(0);
    const diag = frameDiag.snapshot();
    expect(diag.resyncTotal).toBe(2);
    expect(diag.rewindTotal).toBe(1);
    expect(diag.invalidateResync).toBe(2);
    expect(diag.invalidateWrap).toBe(0);
  });

  it("presents through a code hole instead of parking on the code before it", async () => {
    // Sparse keys, as the bike stage has them: 0..3 dense, then a 37-code
    // hole. Nearest snapping holds code 3's pose for the hole's first half,
    // which reads as a ~600 ms freeze followed by a jump to 40.
    const sparse = [0, 1, 2, 3, 40, 41, 42];
    renderState.timeCodes = sparse;
    stageState.stageInfo = {
      start_time_code: 0,
      end_time_code: 42,
      time_codes_per_second: 10,
    } as any;
    renderState.time = 0;
    const v = viewer();
    installPlaybackDriver(v);
    v.onAdvanceTime!(0); // presents 0
    await flush(); // its look-ahead lands: 1..3 and 40..42 buffered

    const presented: number[] = [];
    for (let i = 0; i < 5; i++) {
      v.onAdvanceTime!(0.1); // 10 tcps x 0.1 s = one code per frame
      presented.push(renderState.time!);
      await flush();
    }

    // Every frame reached a new time: past the buffered codes the pose follows
    // the playhead through the hole instead of standing still for 18 codes and
    // then jumping to 40.
    expect(presented).toEqual([1, 2, 3, 4, 5]);
    // Unauthored reads as -1, not as 0 (which means "on the last code").
    expect(frameDiag.snapshot().nextCodeGap).toBe(-1);
  });

  it("quantizes hole times onto the tcps grid", async () => {
    const sparse = [0, 1, 2, 3, 40, 41, 42];
    renderState.timeCodes = sparse;
    stageState.stageInfo = {
      start_time_code: 0,
      end_time_code: 42,
      time_codes_per_second: 10,
    } as any;
    renderState.time = 4.35; // off the grid on purpose
    const v = viewer();
    installPlaybackDriver(v);
    v.onAdvanceTime!(0);
    await flush();

    const presented = [renderState.time!];
    for (let i = 0; i < 3; i++) {
      v.onAdvanceTime!(0.007); // 0.07 codes per frame: under one grid step
      presented.push(renderState.time!);
      await flush();
    }

    // The same input times produce the same f64 keys on every loop pass, so
    // the backend pose-frame cache (keyed by the exact f64) hits from the
    // second pass on. A repeated time is a frame the same pose serves.
    expect(presented).toEqual([4.4, 4.4, 4.5, 4.6]);
    for (const time of presented) expect(Object.is(time, Math.round(time * 10) / 10)).toBe(true);
  });

  it("serves hole frames from the hole batch instead of one fetch per pose", async () => {
    const sparse = [0, 1, 2, 3, 40, 41, 42];
    renderState.timeCodes = sparse;
    stageState.stageInfo = {
      start_time_code: 0,
      end_time_code: 42,
      time_codes_per_second: 10,
    } as any;
    renderState.time = 4.5;
    const v = viewer();
    installPlaybackDriver(v);
    v.onAdvanceTime!(0); // presents 4.5, then claims the hole's grid times
    await flush();

    // The claim stops at the hole's exit code: the authored range is the next
    // claim's business, and mixing the two would span both regimes at once.
    const batch = mockedInvoke.mock.calls.filter(([cmd]) => cmd === "get_animated_pose_batch");
    expect(batch.at(-1)![1]).toEqual({
      stageId: stageState.activeStageId,
      times: [4.6, 4.7, 4.8, 4.9, 5, 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.7],
    });

    mockedInvoke.mockClear();
    for (let i = 0; i < 3; i++) {
      v.onAdvanceTime!(0.01); // one grid step per frame
      await flush();
    }
    // Nothing on the wire: every hole frame came out of the batch.
    expect(singlePoseCalls()).toHaveLength(0);
    expect(renderState.heldTime).toBeNull();
  });

  it("crosses a hole's exit code once, without overshooting or skipping", async () => {
    const sparse = [0, 1, 2, 3, 40, 41, 42];
    renderState.timeCodes = sparse;
    stageState.stageInfo = {
      start_time_code: 0,
      end_time_code: 42,
      time_codes_per_second: 10,
    } as any;
    renderState.time = 39.5;
    const v = viewer();
    installPlaybackDriver(v);
    v.onAdvanceTime!(0);
    await flush();
    frameDiag.reset();

    const presented = [renderState.time!];
    for (let i = 0; i < 3; i++) {
      v.onAdvanceTime!(0.04); // 0.4 codes per frame
      presented.push(renderState.time!);
      await flush();
    }

    // Monotone across the exit, and the authored code after it is reached:
    // the hole's own regime ends where snapToPlayableTime hands back to the
    // nearest code. A rounded step past 41 that then snapped back onto it
    // would read as a loop wrap and drop the whole window.
    expect(presented).toEqual([39.5, 39.9, 40.3, 41]);
    expect(frameDiag.snapshot().invalidateWrap).toBe(0);
  });

  it("does not park at the stage seam when the keys miss it", () => {
    renderState.timeCodes = [10, 11, 12];
    stageState.stageInfo = {
      start_time_code: 0,
      end_time_code: 42,
      time_codes_per_second: 10,
    } as any;
    const v = viewer();
    installPlaybackDriver(v);

    renderState.time = 1;
    v.onAdvanceTime!(0);
    expect(renderState.time).toBe(1);

    renderState.time = 41;
    v.onAdvanceTime!(0);
    expect(renderState.time).toBe(41);
  });

  it("attributes the loop wrap's invalidation to the wrap, not to a resync", () => {
    const loop = Array.from({ length: 40 }, (_, i) => i);
    renderState.timeCodes = loop;
    stageState.stageInfo = {
      start_time_code: 0,
      end_time_code: 39,
      time_codes_per_second: 60,
    } as any;
    renderState.time = 33;
    const v = viewer();
    installPlaybackDriver(v);
    v.onAdvanceTime!(0); // presents 33
    frameDiag.reset();

    v.onAdvanceTime!(0.1); // presents 39
    v.onAdvanceTime!(0.1); // wraps to 6: the buffer is dropped by the wrap

    const diag = frameDiag.snapshot();
    expect(diag.invalidateWrap).toBe(1);
    expect(diag.invalidateResync).toBe(0);
    expect(diag.rewindTotal).toBe(0);
  });

  it("claims the post-wrap window before stepping instead of single-fetching", async () => {
    // The soak's wrap chain: the wrap drops the end-of-loop window while its
    // batch is still on the wire, and the wrap frame then asks for a code
    // nothing holds. Claiming the post-wrap window from the wrap target
    // BEFORE the step puts that pose at slot 0, so the frame holds for the
    // batch instead of paying a single fetch behind the tail batch's wall.
    const loop = Array.from({ length: 40 }, (_, i) => i);
    renderState.timeCodes = loop;
    stageState.stageInfo = {
      start_time_code: 0,
      end_time_code: 39,
      time_codes_per_second: 60,
    } as any;
    await flush(); // the load's own seed settles first
    let releaseTail!: () => void;
    const tailOnWire = new Promise<void>((resolve) => (releaseTail = resolve));
    let batches = 0;
    mockedInvoke.mockImplementation(async (cmd: string, args: any) => {
      if (cmd === "get_scene_manifest") return [];
      if (cmd === "get_time_codes") return loop;
      if (cmd === "get_animated_pose") return encodePoseFrame([], emptyPoseBatch());
      if (cmd === "get_animated_pose_batch") {
        if (batches++ === 0) await tailOnWire; // the tail claim nobody consumes
        return poseBatch(args.times.length);
      }
      throw new Error(`unexpected command: ${cmd}`);
    });
    renderState.time = 33;
    const v = viewer();
    installPlaybackDriver(v);

    v.onAdvanceTime!(0); // presents 33, claims the clamped tail 34..39 — hangs
    await flush();
    mockedInvoke.mockClear();

    v.onAdvanceTime!(0.1); // 39: held on the tail batch
    await flush();
    v.onAdvanceTime!(0.1); // wraps to 6
    await flush();

    // Claimed, not refused behind the hanging tail batch (the adoption), and
    // the wrap target it carries is what the frame waits for.
    const batchesIssued = mockedInvoke.mock.calls.filter(([cmd]) => cmd === "get_animated_pose_batch");
    expect(batchesIssued).toHaveLength(1);
    expect(batchesIssued[0]![1]).toEqual({
      stageId: stageState.activeStageId,
      times: loop.slice(6, 6 + 12),
    });
    expect(singlePoseCalls()).toHaveLength(0);

    // The tail batch lands stale: dropped, window intact.
    releaseTail();
    await flush();
    expect(poseCoverage(6)).toBe(11);

    // And the next code presents straight out of the window.
    v.onAdvanceTime!(1 / 60); // code 7
    expect(renderState.time).toBe(7);
    expect(singlePoseCalls()).toHaveLength(0);
  });
});

describe("resetLoadedScene", () => {
  it("drops the scene and the texture memo so a closed stage holds no images", () => {
    // The memo is cleared again at the next load, but a stage closed with
    // no reload after it would keep the last scene's decoded images.
    const load = vi.fn(() => new THREE.Texture());
    loadCachedTexture("/Textures/texgen_7.png", () => {}, load);

    const group = new THREE.Group();
    const scene = new THREE.Scene();
    scene.add(group);
    const kit = { loadedGroup: group, scene } as unknown as RendererKit;

    resetLoadedScene(kit);

    expect(scene.children).not.toContain(group);
    loadCachedTexture("/Textures/texgen_7.png", () => {}, load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("drops the selection visuals with the scene", () => {
    // The frame loop only redraws the box while selectedNode is set: a
    // close would freeze the last-drawn box over the empty view.
    const group = new THREE.Group();
    const scene = new THREE.Scene();
    scene.add(group);
    const helper = { visible: true } as unknown as THREE.Box3Helper;
    const kit = {
      loadedGroup: group,
      scene,
      selectedNode: group,
      selectionHelper: helper,
    } as unknown as RendererKit;

    resetLoadedScene(kit);

    expect(kit.selectedNode).toBeNull();
    expect(helper.visible).toBe(false);
  });

  it("hides the timeline bar so no stale player hangs over the empty view or the next load", () => {
    // The bar renders on viewer.hasAnimation alone: a close (or the reset at
    // the next load-start) left the previous stage's flags set, so the bar
    // stayed on screen doing nothing until the new scene integrated.
    const group = new THREE.Group();
    const scene = new THREE.Scene();
    scene.add(group);
    const kit = {
      loadedGroup: group,
      scene,
      hasAnimation: true,
      animationDuration: 96,
      animationProgress: 42,
    } as unknown as RendererKit;

    resetLoadedScene(kit);

    expect(kit.hasAnimation).toBe(false);
    expect(kit.animationDuration).toBe(0);
    expect(kit.animationProgress).toBe(0);
  });
});

describe("render cache lifetime", () => {
  const KING = readFileSync(
    fileURLToPath(new URL("../materialx/fixtures/King_mat.mtlx", import.meta.url)),
    "utf8",
  );
  const CORE_URL = new URL("../../../static/materialx/JsMaterialXCore.js", import.meta.url).href;

  it("keeps texture and MaterialX caches across a same-stage rebuild and clears them on reset/close", async () => {
    clearRenderCaches();
    const refreshSpy = vi.spyOn(renderState, "refreshAfterEdit").mockResolvedValue(true);
    const loadSceneSpy = vi
      .spyOn(renderState, "loadRenderScene")
      .mockResolvedValue(namedGroup("/Scene/Shape").group);
    try {
      const load = vi.fn((onLoad: () => void) => {
        onLoad();
        return new THREE.Texture();
      });
      await loadCachedTexture("/Textures/cache_life.png", () => {}, load);
      expect(load).toHaveBeenCalledTimes(1);

      const fetchDocument = vi.fn(async () => KING);
      const deps = { fetchDocument, coreUrl: CORE_URL };
      const info = {
        name: "Mat",
        surface: null,
        mtlx_source: { file_path: "/assets/cache-life/King_mat.mtlx", material_name: "M_King_B" },
      };
      await applyMtlxResolution([info], deps);
      expect(fetchDocument).toHaveBeenCalledTimes(1);

      const kit = integrateKit();
      kit.loadedGroup = new THREE.Group();
      kit.scene!.add(kit.loadedGroup);
      const rebuilt = await refreshSceneAfterEdit(kit, ["/"]);
      expect(rebuilt).toBe(true);

      await loadCachedTexture("/Textures/cache_life.png", () => {}, load);
      expect(load).toHaveBeenCalledTimes(1);
      await applyMtlxResolution([info], deps);
      expect(fetchDocument).toHaveBeenCalledTimes(1);

      resetLoadedScene(kit);
      await loadCachedTexture("/Textures/cache_life.png", () => {}, load);
      expect(load).toHaveBeenCalledTimes(2);
      await applyMtlxResolution([info], deps);
      expect(fetchDocument).toHaveBeenCalledTimes(2);
    } finally {
      refreshSpy.mockRestore();
      loadSceneSpy.mockRestore();
      clearRenderCaches();
    }
  });

  it("clears the stage caches when a new stage enters through loadRustScene", async () => {
    clearRenderCaches();
    const loadSceneSpy = vi.spyOn(renderState, "loadRenderScene").mockResolvedValue(null);
    try {
      const load = vi.fn((onLoad: () => void) => {
        onLoad();
        return new THREE.Texture();
      });
      await loadCachedTexture("/Textures/stage_enter.png", () => {}, load);
      expect(load).toHaveBeenCalledTimes(1);

      await loadRustScene({ scene: new THREE.Scene(), animationProgress: 0 } as unknown as RendererKit);
      await loadCachedTexture("/Textures/stage_enter.png", () => {}, load);
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      loadSceneSpy.mockRestore();
      clearRenderCaches();
    }
  });

  it("keeps the UDIM atlas cache across a keepCaches reset and drops it on a full reset", async () => {
    clearRenderCaches();
    const kit = integrateKit();
    const loader = vi.fn(async () => new THREE.DataTexture(new Uint8Array([255, 0, 0, 255]), 1, 1));
    const surface: PreviewSurface = {
      diffuse_color: null,
      roughness: null,
      metallic: null,
      opacity: null,
      normal: null,
      textures: [
        {
          input: "diffuseColor",
          file_path: "/cache/cache_life.<UDIM>.png",
          st_primvar: "st",
          udim_tiles: [{ tile: 1001, file_path: "/cache/cache_life.1001.png" }],
        },
      ],
    };
    try {
      const first = convertMaterial({ name: "Udim", surface }, null, loader);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(loader).toHaveBeenCalledTimes(1);
      const atlas = first.userData.udimAtlas as THREE.DataArrayTexture;
      expect(atlas).toBeInstanceOf(THREE.DataArrayTexture);
      const atlasDisposed = vi.fn();
      atlas.addEventListener("dispose", atlasDisposed);
      const materialDisposed = vi.fn();
      first.addEventListener("dispose", materialDisposed);
      const oldGroup = new THREE.Group();
      oldGroup.add(new THREE.Mesh(new THREE.BoxGeometry(), first));
      kit.loadedGroup = oldGroup;
      kit.scene!.add(oldGroup);

      resetLoadedScene(kit, { keepCaches: true });
      expect(materialDisposed).toHaveBeenCalledOnce();
      expect(atlasDisposed).not.toHaveBeenCalled();

      const second = convertMaterial({ name: "Udim", surface }, null, loader);
      expect(loader).toHaveBeenCalledTimes(1);
      expect(second.userData.udimAtlas).toBe(atlas);

      resetLoadedScene(kit);
      expect(atlasDisposed).toHaveBeenCalledOnce();
      convertMaterial({ name: "Udim", surface }, null, loader);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(loader).toHaveBeenCalledTimes(2);
    } finally {
      clearRenderCaches();
    }
  });
});

describe("integrateScene", () => {
  it("re-binds the selection to the rebuilt subtree", () => {
    // A rebuild disposes the old group: without the re-bind the selection
    // box and the gizmo keep tracking a detached node until the user
    // clicks the prim's tree row again.
    const kit = integrateKit();
    const old = namedGroup("/Scene/Shape");
    kit.selectedNode = old.node;
    stageState.selectedPath = "/Scene/Shape";

    const rebuilt = namedGroup("/Scene/Shape");
    integrateScene(kit, rebuilt.group);

    expect(kit.selectedNode).toBe(rebuilt.node);
  });

  it("clears the selection when the rebuilt subtree lost the selected path", () => {
    const kit = integrateKit();
    const old = namedGroup("/Scene/Gone");
    kit.selectedNode = old.node;
    stageState.selectedPath = "/Scene/Gone";

    const rebuilt = namedGroup("/Scene/Shape");
    integrateScene(kit, rebuilt.group);

    expect(kit.selectedNode).toBeNull();
  });

  it("reapplies a bridge-pinned view over the automatic framing", () => {
    // An agent's pinned view has to survive the reframe, or its screenshots
    // stop being comparable across rebuilds.
    const kit = integrateKit();
    kit.pinnedCamera = {
      position: new THREE.Vector3(5, 6, 7),
      target: new THREE.Vector3(1, 2, 3),
    };

    integrateScene(kit, namedGroup("/Scene/Shape").group);

    expect(kit.camera.position.toArray()).toEqual([5, 6, 7]);
    expect(kit.controls.target.toArray()).toEqual([1, 2, 3]);
    // The pin must not become the controls baseline: Reset View restores it.
    expect(kit.controls.saveState).toHaveBeenCalledTimes(1);
  });

  it("keeps the field of view across the reframe", () => {
    // fov is a viewer setting, not a framing result: a CLI or bridge fov has
    // to outlast the rebuild the way a pinned view does.
    const kit = integrateKit();
    kit.camera.fov = 40;

    integrateScene(kit, namedGroup("/Scene/Shape").group);

    expect(kit.camera.fov).toBe(40);
  });

  it("requests a shadow redraw for the new geometry", () => {
    // Load, rebuild and stage switch all land here: the map holds the old
    // scene's casters until it is redrawn.
    const kit = integrateKit();
    consumeShadowUpdate();

    integrateScene(kit, namedGroup("/Scene/Shape").group);

    expect(consumeShadowUpdate()).toBe(true);
  });

  it("scales the studio key light bias by shadowBiasScale", () => {
    const kit = integrateKit();
    kit.dirLight = new THREE.DirectionalLight();
    kit.dirLight.shadow.mapSize.width = 2048;
    kit.dirLight.shadow.mapSize.height = 2048;
    try {
      viewerSettings.shadowBiasScale = 2;
      integrateScene(kit, namedGroup("/Scene/Shape").group);

      // Empty group falls back to size 10; the light reach is 1.2 * size.
      const expected = ((2 * (10 * 1.2)) / 2048) * 1.5 * 2;
      expect(kit.dirLight.shadow.normalBias).toBeCloseTo(expected, 10);
    } finally {
      viewerSettings.shadowBiasScale = 1;
    }
  });
});

describe("refreshSceneAfterEdit", () => {
  it("preserves the free-camera view across a root full rebuild", async () => {
    const kit = integrateKit();
    const oldGroup = new THREE.Group();
    kit.loadedGroup = oldGroup;
    kit.scene!.add(oldGroup);
    kit.camera.position.set(3, 4, 5);
    kit.controls.target.set(1, 2, 3);
    kit.camera.fov = 50;
    const refreshSpy = vi.spyOn(renderState, "refreshAfterEdit").mockResolvedValue(true);
    const loadSpy = vi
      .spyOn(renderState, "loadRenderScene")
      .mockResolvedValue(namedGroup("/Scene/Shape").group);

    const rebuilt = await refreshSceneAfterEdit(kit, ["/"]);

    expect(rebuilt).toBe(true);
    expect(refreshSpy).toHaveBeenCalledWith(["/"]);
    expect(loadSpy).toHaveBeenCalled();
    expect(kit.loadedGroup).not.toBe(oldGroup);
    expect(kit.camera.position.toArray()).toEqual([3, 4, 5]);
    expect(kit.controls.target.toArray()).toEqual([1, 2, 3]);
    expect(kit.camera.fov).toBe(50);
    refreshSpy.mockRestore();
    loadSpy.mockRestore();
  });

  it("opens the error modal when a structural fallback rebuild fails to load", async () => {
    const kit = integrateKit();
    const oldGroup = new THREE.Group();
    kit.loadedGroup = oldGroup;
    kit.scene!.add(oldGroup);
    const previousModal = loadOrchestrator.modalError;
    loadOrchestrator.modalError = null;
    mockedInvoke.mockRejectedValueOnce(new Error("manifest fetch failed"));
    const refreshSpy = vi.spyOn(renderState, "refreshAfterEdit").mockResolvedValue(true);
    try {
      const rebuilt = await refreshSceneAfterEdit(kit, ["/"]);

      expect(rebuilt).toBe(false);
      expect(renderState.status).toBe("error");
      expect(loadOrchestrator.modalError).toContain("Error Rendering USD");
      expect(loadOrchestrator.modalError).toContain("manifest fetch failed");
    } finally {
      loadOrchestrator.modalError = previousModal;
      refreshSpy.mockRestore();
    }
  });

  it("clears stranded texture progress when a structural edit rebuild runs", async () => {
    const kit = integrateKit();
    const oldGroup = new THREE.Group();
    kit.loadedGroup = oldGroup;
    kit.scene!.add(oldGroup);
    const refreshSpy = vi.spyOn(renderState, "refreshAfterEdit").mockResolvedValue(true);
    const loadSpy = vi
      .spyOn(renderState, "loadRenderScene")
      .mockResolvedValue(namedGroup("/Scene/Shape").group);
    loadOrchestrator.loadingProgress = { stage: "Loading Textures 1/3", percent: 96 };
    try {
      await refreshSceneAfterEdit(kit, ["/"]);

      expect(loadOrchestrator.loadingProgress).toBeNull();
    } finally {
      refreshSpy.mockRestore();
      loadSpy.mockRestore();
    }
  });

  it("keeps a pinned or look-through camera view across a rebuild", async () => {
    const kit = integrateKit();
    kit.loadedGroup = new THREE.Group();
    kit.scene!.add(kit.loadedGroup);
    kit.camera.position.set(0, 0, 1);
    kit.camera.fov = 60;
    kit.pinnedCamera = {
      position: new THREE.Vector3(5, 6, 7),
      target: new THREE.Vector3(1, 2, 3),
    };
    kit.pinnedCameraPath = "/Scene/Cam";
    const refreshSpy = vi.spyOn(renderState, "refreshAfterEdit").mockResolvedValue(true);
    const loadSpy = vi
      .spyOn(renderState, "loadRenderScene")
      .mockResolvedValue(namedGroup("/Scene/Shape").group);

    await refreshSceneAfterEdit(kit, ["/"]);

    expect(kit.camera.position.toArray()).toEqual([5, 6, 7]);
    expect(kit.controls.target.toArray()).toEqual([1, 2, 3]);
    expect(kit.camera.fov).toBe(60);
    expect(kit.pinnedCameraPath).toBe("/Scene/Cam");
    refreshSpy.mockRestore();
    loadSpy.mockRestore();
  });

  it("keeps the incremental path unchanged when no rebuild is needed", async () => {
    const kit = integrateKit();
    const oldGroup = new THREE.Group();
    kit.loadedGroup = oldGroup;
    kit.scene!.add(oldGroup);
    kit.camera.position.set(1, 2, 3);
    kit.controls.target.set(4, 5, 6);
    const refreshSpy = vi.spyOn(renderState, "refreshAfterEdit").mockResolvedValue(false);
    const loadSpy = vi.spyOn(renderState, "loadRenderScene");

    const rebuilt = await refreshSceneAfterEdit(kit, ["/Scene/Shape"]);

    expect(rebuilt).toBe(false);
    expect(loadSpy).not.toHaveBeenCalled();
    expect(kit.loadedGroup).toBe(oldGroup);
    expect(kit.camera.position.toArray()).toEqual([1, 2, 3]);
    expect(kit.controls.target.toArray()).toEqual([4, 5, 6]);
    refreshSpy.mockRestore();
    loadSpy.mockRestore();
  });

  it("reloads the audio manager sources after an in-place edit refresh", async () => {
    const kit = integrateKit();
    const { group } = namedGroup("/Scene/Shape");
    kit.scene!.add(group);
    renderState.audioSources = [];
    integrateScene(kit, group);
    const manager = getAudioManager();
    expect(manager).not.toBeNull();
    const setSources = vi.spyOn(manager!, "setSources").mockImplementation(() => {});
    const after = [{ path: "/Scene/Audio", name: "Audio" } as AudioSourceInfo];
    const refreshSpy = vi.spyOn(renderState, "refreshAfterEdit").mockImplementation(async () => {
      renderState.audioSources = after;
      return false;
    });
    try {
      expect(await refreshSceneAfterEdit(kit, ["/Scene/Shape"])).toBe(false);
      expect(setSources).toHaveBeenCalledTimes(1);
      expect(setSources).toHaveBeenCalledWith(after);
    } finally {
      disposeAudioManager();
      renderState.audioSources = [];
      refreshSpy.mockRestore();
    }
  });

  it("refetches stage lights and cameras when a variant refresh patches in place", async () => {
    const kit = integrateKit();
    kit.stageLights = [];
    kit.stageCameras = [];
    const previous = stageState.activeStageId;
    stageState.activeStageId = 7;
    const lights = [{ path: "/standard_shader_ball_scene/lights/emitterTop/light0" } as LightInfo];
    const cameras = [{ path: "/standard_shader_ball_scene/camera", name: "camera" } as CameraInfo];
    mockedInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "get_stage_lights") return lights;
      if (cmd === "get_stage_cameras") return cameras;
      throw new Error(`unexpected command: ${cmd}`);
    });
    const refreshSpy = vi.spyOn(renderState, "refreshAfterEdit").mockResolvedValue(false);
    const loadSpy = vi.spyOn(renderState, "loadRenderScene");
    try {
      const rebuilt = await refreshSceneAfterEdit(kit, ["/standard_shader_ball_scene"]);

      expect(rebuilt).toBe(false);
      expect(loadSpy).not.toHaveBeenCalled();
      expect(refreshSpy).toHaveBeenCalledWith(["/standard_shader_ball_scene"]);
      expect(mockedInvoke).toHaveBeenCalledWith("get_stage_lights", { stageId: 7 });
      expect(mockedInvoke).toHaveBeenCalledWith("get_stage_cameras", { stageId: 7 });
      expect(kit.stageLights).toBe(lights);
      expect(kit.stageCameras).toBe(cameras);
    } finally {
      stageState.activeStageId = previous;
      refreshSpy.mockRestore();
      loadSpy.mockRestore();
    }
  });

  it("ignores stage lights and cameras that land after the active stage changed", async () => {
    const kit = integrateKit();
    kit.stageLights = [];
    kit.stageCameras = [];
    const previous = stageState.activeStageId;
    stageState.activeStageId = 7;
    let resolveLights!: (value: LightInfo[]) => void;
    let resolveCameras!: (value: CameraInfo[]) => void;
    const pendingLights = new Promise<LightInfo[]>((resolve) => {
      resolveLights = resolve;
    });
    const pendingCameras = new Promise<CameraInfo[]>((resolve) => {
      resolveCameras = resolve;
    });
    let started!: () => void;
    const lightsRequested = new Promise<void>((resolve) => {
      started = resolve;
    });
    mockedInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "get_stage_lights") {
        started();
        return pendingLights;
      }
      if (cmd === "get_stage_cameras") return pendingCameras;
      throw new Error(`unexpected command: ${cmd}`);
    });
    const refreshSpy = vi.spyOn(renderState, "refreshAfterEdit").mockResolvedValue(false);
    try {
      const pending = refreshSceneAfterEdit(kit, ["/standard_shader_ball_scene"]);
      await lightsRequested;
      stageState.activeStageId = 8;
      resolveLights([{ path: "/old/light" } as LightInfo]);
      resolveCameras([{ path: "/old/cam", name: "cam" } as CameraInfo]);

      expect(await pending).toBe(false);
      expect(kit.stageLights).toEqual([]);
      expect(kit.stageCameras).toEqual([]);
    } finally {
      stageState.activeStageId = previous;
      refreshSpy.mockRestore();
    }
  });

  it("applies the surviving stage light or camera when the other fetch fails", async () => {
    const kit = integrateKit();
    kit.stageLights = [];
    kit.stageCameras = [];
    const previous = stageState.activeStageId;
    stageState.activeStageId = 7;
    const refreshSpy = vi.spyOn(renderState, "refreshAfterEdit").mockResolvedValue(false);
    try {
      mockedInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "get_stage_lights") throw new Error("lights unavailable");
        if (cmd === "get_stage_cameras") return [{ path: "/cam", name: "cam" } as CameraInfo];
        throw new Error(`unexpected command: ${cmd}`);
      });
      expect(await refreshSceneAfterEdit(kit, ["/Scene/Shape"])).toBe(false);
      expect(kit.stageLights).toEqual([]);
      expect(kit.stageCameras).toHaveLength(1);

      mockedInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "get_stage_lights") return [{ path: "/light" } as LightInfo];
        if (cmd === "get_stage_cameras") throw new Error("cameras unavailable");
        throw new Error(`unexpected command: ${cmd}`);
      });
      expect(await refreshSceneAfterEdit(kit, ["/Scene/Shape"])).toBe(false);
      expect(kit.stageLights).toHaveLength(1);
      expect(kit.stageCameras).toEqual([]);
    } finally {
      stageState.activeStageId = previous;
      refreshSpy.mockRestore();
    }
  });

  it("reapplies current graphics settings to materials swapped in place", async () => {
    const kit = integrateKit();
    kit.renderer = {
      setPixelRatio: vi.fn(),
      transmissionResolutionScale: 1,
      toneMapping: THREE.ACESFilmicToneMapping,
      shadowMap: { type: THREE.PCFShadowMap },
      capabilities: { getMaxAnisotropy: () => 16 },
    } as unknown as RendererKit["renderer"];
    kit.showWireframe = true;
    kit.sceneSize = 10;
    kit.sceneCenter = new THREE.Vector3();
    const material = new THREE.MeshPhysicalMaterial({ transmission: 1, roughness: 0.5 });
    material.userData.authoredTransmission = 1;
    material.userData.authoredRoughness = 0.5;
    const group = new THREE.Group();
    group.add(new THREE.Mesh(new THREE.BoxGeometry(), material));
    kit.loadedGroup = group;
    kit.scene!.add(group);
    kit.scene!.environment = new THREE.Texture();
    const previous = {
      mode: viewerSettings.transmissionMode,
      roughness: viewerSettings.roughnessScale,
      env: viewerSettings.envMapIntensity,
    };
    const refreshSpy = vi.spyOn(renderState, "refreshAfterEdit").mockResolvedValue(false);
    vi.stubGlobal("window", { devicePixelRatio: 1 });
    try {
      viewerSettings.transmissionMode = "opaque";
      viewerSettings.roughnessScale = 2;
      viewerSettings.envMapIntensity = 0.5;
      expect(await refreshSceneAfterEdit(kit, ["/Scene/Shape"])).toBe(false);
      expect(material.wireframe).toBe(true);
      expect(material.transmission).toBe(0);
      expect(material.roughness).toBeCloseTo(1, 5);
      expect(kit.scene!.environmentIntensity).toBeCloseTo(0.5, 5);
    } finally {
      viewerSettings.transmissionMode = previous.mode;
      viewerSettings.roughnessScale = previous.roughness;
      viewerSettings.envMapIntensity = previous.env;
      refreshSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe("syncLightRig", () => {
  it("requests a shadow redraw when the light rig changes", () => {
    const kit = integrateKit();
    kit.renderer = { toneMappingExposure: 1 } as unknown as RendererKit["renderer"];
    kit.dirLight = new THREE.DirectionalLight();
    kit.sceneCenter = new THREE.Vector3();
    kit.sceneSize = 10;
    consumeShadowUpdate();

    syncLightRig(kit, 45, 45);

    expect(consumeShadowUpdate()).toBe(true);
  });
});

describe("syncGraphicsSettings shadow triggers", () => {
  // Only the two shadow branches matter here: the material walk needs no
  // scene, so the kit stays a plain object.
  function graphicsKit(): RendererKit {
    return {
      renderer: {
        shadowMap: { type: THREE.PCFShadowMap, enabled: true, needsUpdate: false },
        toneMapping: THREE.ACESFilmicToneMapping,
        toneMappingExposure: 1,
        setPixelRatio: vi.fn(),
        capabilities: { getMaxAnisotropy: () => 16 },
      },
      scene: null,
      sceneSize: 10,
      dirLight: null,
      sceneLights: [],
      loadedGroup: null,
    } as unknown as RendererKit;
  }

  const settings = { size: viewerSettings.shadowMapSize, type: viewerSettings.shadowMapType };
  beforeEach(() => {
    settings.size = viewerSettings.shadowMapSize;
    settings.type = viewerSettings.shadowMapType;
    // syncGraphicsSettings reads the device pixel ratio it applies.
    vi.stubGlobal("window", { devicePixelRatio: 1 });
  });
  afterEach(() => {
    viewerSettings.shadowMapSize = settings.size;
    viewerSettings.shadowMapType = settings.type;
    vi.unstubAllGlobals();
  });

  it("requests a redraw when the shadow map type changes", () => {
    // A new type recompiles the depth materials: without a request the map
    // keeps sampling the old one until some caster moves.
    const kit = graphicsKit();
    viewerSettings.shadowMapType = "VSM";
    consumeShadowUpdate();

    syncGraphicsSettings(kit);

    expect(kit.renderer.shadowMap.type).toBe(THREE.VSMShadowMap);
    expect(consumeShadowUpdate()).toBe(true);
  });

  it("applies PCF and requests a redraw when the shadow map type changes", () => {
    const kit = graphicsKit();
    kit.renderer.shadowMap.type = THREE.BasicShadowMap;
    viewerSettings.shadowMapType = "PCF";
    consumeShadowUpdate();

    syncGraphicsSettings(kit);

    expect(kit.renderer.shadowMap.type).toBe(THREE.PCFShadowMap);
    expect(consumeShadowUpdate()).toBe(true);
  });

  it("maps a legacy PCFSoft value to PCF", () => {
    const kit = graphicsKit();
    kit.renderer.shadowMap.type = THREE.BasicShadowMap;
    viewerSettings.shadowMapType = "PCFSoft";
    consumeShadowUpdate();

    syncGraphicsSettings(kit);

    expect(kit.renderer.shadowMap.type).toBe(THREE.PCFShadowMap);
    expect(consumeShadowUpdate()).toBe(true);
  });

  it("requests a redraw when the shadow map size changes", () => {
    const kit = graphicsKit();
    kit.dirLight = {
      shadow: { mapSize: { width: 512, height: 512 }, map: null },
    } as unknown as THREE.DirectionalLight;
    viewerSettings.shadowMapSize = 4096;
    consumeShadowUpdate();

    syncGraphicsSettings(kit);

    expect(kit.dirLight!.shadow.mapSize.width).toBe(4096);
    // The rig's directional light shadows the same double-sided geometry, so
    // its normal bias follows the new map size too.
    expect(kit.dirLight!.shadow.normalBias).toBeCloseTo(((2 * (kit.sceneSize * 1.2)) / 4096) * 1.5, 10);
    expect(consumeShadowUpdate()).toBe(true);
  });

  it("applies material settings live to every mesh material", () => {
    const kit = graphicsKit();
    const scene = new THREE.Scene();
    kit.scene = scene;
    const glass = new THREE.MeshPhysicalMaterial({ transmission: 1 });
    glass.userData.authoredTransmission = 1;
    const textured = new THREE.MeshPhysicalMaterial();
    textured.normalMap = new THREE.Texture();
    const plain = new THREE.MeshPhysicalMaterial();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), [glass, textured]);
    scene.add(mesh, new THREE.Mesh(new THREE.BoxGeometry(), plain));

    const previous = {
      mode: viewerSettings.transmissionMode,
      quality: viewerSettings.transmissionQuality,
      thickness: viewerSettings.transmissionThickness,
      strength: viewerSettings.normalMapStrength,
    };
    try {
      viewerSettings.transmissionMode = "opaque";
      viewerSettings.transmissionQuality = 0.5;
      viewerSettings.transmissionThickness = 0.25;
      viewerSettings.normalMapStrength = 1.5;
      syncGraphicsSettings(kit);

      expect(glass.transmission).toBe(0);
      expect(glass.thickness).toBe(0.25);
      expect(plain.thickness).toBe(0);
      expect(kit.renderer.transmissionResolutionScale).toBe(0.5);
      expect(textured.normalScale.x).toBe(1.5);
      expect(textured.normalScale.y).toBe(1.5);
      expect(plain.normalScale.x).toBe(1);

      viewerSettings.transmissionMode = "screen-space";
      syncGraphicsSettings(kit);

      expect(glass.transmission).toBe(1);
    } finally {
      viewerSettings.transmissionMode = previous.mode;
      viewerSettings.transmissionQuality = previous.quality;
      viewerSettings.transmissionThickness = previous.thickness;
      viewerSettings.normalMapStrength = previous.strength;
    }
  });

  it("applies the normal map green flip together with the strength", () => {
    const kit = graphicsKit();
    const scene = new THREE.Scene();
    kit.scene = scene;
    const material = new THREE.MeshPhysicalMaterial();
    material.normalMap = new THREE.Texture();
    scene.add(new THREE.Mesh(new THREE.BoxGeometry(), material));

    try {
      viewerSettings.normalMapStrength = 1.5;
      viewerSettings.normalMapFlipGreen = true;
      syncGraphicsSettings(kit);

      expect(material.normalScale.x).toBe(1.5);
      expect(material.normalScale.y).toBe(-1.5);

      viewerSettings.normalMapFlipGreen = false;
      syncGraphicsSettings(kit);

      expect(material.normalScale.y).toBe(1.5);
    } finally {
      viewerSettings.normalMapStrength = 1;
      viewerSettings.normalMapFlipGreen = false;
    }
  });

  it("scales clearcoat, roughness and metalness from their authored base without compounding", () => {
    const kit = graphicsKit();
    const scene = new THREE.Scene();
    kit.scene = scene;
    const material = new THREE.MeshPhysicalMaterial({
      clearcoat: 0.5,
      clearcoatRoughness: 0.4,
      roughness: 0.6,
      metalness: 0.2,
    });
    material.userData.authoredClearcoat = 0.5;
    material.userData.authoredClearcoatRoughness = 0.4;
    material.userData.authoredRoughness = 0.6;
    material.userData.authoredMetalness = 0.2;
    scene.add(new THREE.Mesh(new THREE.BoxGeometry(), material));

    try {
      viewerSettings.clearcoatScale = 2;
      viewerSettings.clearcoatRoughnessScale = 0.5;
      viewerSettings.roughnessScale = 1.5;
      viewerSettings.metalnessScale = 0;
      syncGraphicsSettings(kit);

      expect(material.clearcoat).toBeCloseTo(1, 10);
      expect(material.clearcoatRoughness).toBeCloseTo(0.2, 10);
      expect(material.roughness).toBeCloseTo(0.9, 10);
      expect(material.metalness).toBe(0);

      syncGraphicsSettings(kit);

      expect(material.clearcoat).toBeCloseTo(1, 10);
      expect(material.clearcoatRoughness).toBeCloseTo(0.2, 10);
      expect(material.roughness).toBeCloseTo(0.9, 10);
      expect(material.metalness).toBe(0);
    } finally {
      viewerSettings.clearcoatScale = 1;
      viewerSettings.clearcoatRoughnessScale = 1;
      viewerSettings.roughnessScale = 1;
      viewerSettings.metalnessScale = 1;
    }
  });

  it("applies the scales to the bases recorded by convertMaterial", () => {
    const kit = graphicsKit();
    const scene = new THREE.Scene();
    kit.scene = scene;
    const surface: PreviewSurface = {
      diffuse_color: null,
      roughness: 0.6,
      metallic: 0.2,
      clearcoat: 0.5,
      clearcoat_roughness: 0.4,
      opacity: null,
      normal: null,
      textures: [],
    };
    const material = convertMaterial({ name: "Scaled", surface }, null, async () => new THREE.Texture());
    scene.add(new THREE.Mesh(new THREE.BoxGeometry(), material));

    try {
      viewerSettings.roughnessScale = 2;
      viewerSettings.metalnessScale = 0.5;
      viewerSettings.clearcoatScale = 2;
      viewerSettings.clearcoatRoughnessScale = 0.5;
      syncGraphicsSettings(kit);

      expect(material.roughness).toBeCloseTo(1.2, 10);
      expect(material.metalness).toBeCloseTo(0.1, 10);
      expect(material.clearcoat).toBeCloseTo(1, 10);
      expect(material.clearcoatRoughness).toBeCloseTo(0.2, 10);
    } finally {
      viewerSettings.roughnessScale = 1;
      viewerSettings.metalnessScale = 1;
      viewerSettings.clearcoatScale = 1;
      viewerSettings.clearcoatRoughnessScale = 1;
    }
  });

  it("toggles UDIM atlas mipmaps live and restores the off filter", () => {
    const kit = graphicsKit();
    const scene = new THREE.Scene();
    kit.scene = scene;
    const atlas = new THREE.DataArrayTexture(new Uint8Array(4), 1, 1, 1);
    atlas.generateMipmaps = false;
    atlas.minFilter = THREE.LinearFilter;
    atlas.magFilter = THREE.LinearFilter;
    atlas.userData.isUdimAtlas = true;
    atlas.userData.udimBaseMinFilter = THREE.LinearFilter;
    const material = new THREE.MeshPhysicalMaterial();
    material.userData.udimAtlas = atlas;
    scene.add(new THREE.Mesh(new THREE.BoxGeometry(), material));

    try {
      viewerSettings.udimMipmaps = true;
      syncGraphicsSettings(kit);

      expect(atlas.generateMipmaps).toBe(true);
      expect(atlas.minFilter).toBe(THREE.LinearMipmapLinearFilter);
      expect(atlas.magFilter).toBe(THREE.LinearFilter);

      viewerSettings.udimMipmaps = false;
      syncGraphicsSettings(kit);

      expect(atlas.generateMipmaps).toBe(false);
      expect(atlas.minFilter).toBe(THREE.LinearFilter);
    } finally {
      viewerSettings.udimMipmaps = false;
    }
  });

  it("mipmaps a real converted byte UDIM atlas and leaves a float atlas at its base filter", async () => {
    clearUdimAtlases();
    const kit = graphicsKit();
    const scene = new THREE.Scene();
    kit.scene = scene;
    const udimSurface = (stem: string): PreviewSurface => ({
      diffuse_color: null,
      roughness: null,
      metallic: null,
      opacity: null,
      normal: null,
      textures: [
        {
          input: "diffuseColor",
          file_path: `/cache/${stem}.<UDIM>.png`,
          st_primvar: "st",
          udim_tiles: [{ tile: 1001, file_path: `/cache/${stem}.1001.png` }],
        },
      ],
    });
    const loader: MaterialTextureLoader = async (path) =>
      path.includes("float")
        ? new THREE.DataTexture(new Float32Array([1, 0, 0, 1]), 1, 1, THREE.RGBAFormat, THREE.FloatType)
        : new THREE.DataTexture(new Uint8Array([255, 0, 0, 255]), 1, 1);
    const byteMaterial = convertMaterial({ name: "Byte", surface: udimSurface("byte") }, null, loader);
    const floatMaterial = convertMaterial({ name: "Float", surface: udimSurface("float") }, null, loader);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    const byteAtlas = byteMaterial.userData.udimAtlas as THREE.DataArrayTexture;
    const floatAtlas = floatMaterial.userData.udimAtlas as THREE.DataArrayTexture;
    expect(byteAtlas).toBeInstanceOf(THREE.DataArrayTexture);
    expect(byteAtlas.userData.isUdimAtlas).toBe(true);
    expect(floatAtlas.type).toBe(THREE.FloatType);
    scene.add(
      new THREE.Mesh(new THREE.BoxGeometry(), byteMaterial),
      new THREE.Mesh(new THREE.BoxGeometry(), floatMaterial),
    );

    try {
      viewerSettings.udimMipmaps = true;
      syncGraphicsSettings(kit);

      expect(byteAtlas.generateMipmaps).toBe(true);
      expect(byteAtlas.minFilter).toBe(THREE.LinearMipmapLinearFilter);
      expect(floatAtlas.generateMipmaps).toBe(false);
      expect(floatAtlas.minFilter).toBe(THREE.NearestFilter);
    } finally {
      viewerSettings.udimMipmaps = false;
      clearUdimAtlases();
    }
  });

  it("applies the settings snapshot read before the scene walk", () => {
    const kit = graphicsKit();
    const scene = new THREE.Scene();
    kit.scene = scene;
    const first = new THREE.MeshPhysicalMaterial();
    first.normalMap = new THREE.Texture();
    first.userData.authoredRoughness = 0.5;
    const second = new THREE.MeshPhysicalMaterial();
    second.userData.authoredRoughness = 0.5;
    scene.add(new THREE.Mesh(new THREE.BoxGeometry(), first));
    scene.add(new THREE.Mesh(new THREE.BoxGeometry(), second));
    const setNormalScale = first.normalScale.set.bind(first.normalScale);
    // Mutate a global while the walk runs: the snapshot read at the top must
    // still reach every material in this sync.
    first.normalScale.set = (x: number, y: number) => {
      viewerSettings.roughnessScale = 4;
      return setNormalScale(x, y);
    };
    const previous = {
      strength: viewerSettings.normalMapStrength,
      roughness: viewerSettings.roughnessScale,
    };
    try {
      viewerSettings.normalMapStrength = 1.5;
      viewerSettings.roughnessScale = 2;
      syncGraphicsSettings(kit);

      expect(first.roughness).toBeCloseTo(1, 10);
      expect(second.roughness).toBeCloseTo(1, 10);
    } finally {
      viewerSettings.normalMapStrength = previous.strength;
      viewerSettings.roughnessScale = previous.roughness;
    }
  });

  it("scales shadow bias and normal bias from the base on the rig and scene lights", () => {
    const kit = graphicsKit();
    const dirLight = new THREE.DirectionalLight();
    dirLight.shadow.mapSize.width = 2048;
    dirLight.shadow.mapSize.height = 2048;
    dirLight.shadow.bias = -0.0001;
    kit.dirLight = dirLight;
    const sceneLight = new THREE.DirectionalLight();
    sceneLight.shadow.mapSize.width = 2048;
    sceneLight.shadow.mapSize.height = 2048;
    sceneLight.shadow.bias = -0.0001;
    kit.sceneLights = [sceneLight];
    const baseNormal = ((2 * (kit.sceneSize! * 1.2)) / 2048) * 1.5;

    try {
      viewerSettings.shadowBiasScale = 2;
      consumeShadowUpdate();
      syncGraphicsSettings(kit);

      expect(dirLight.shadow.bias).toBeCloseTo(-0.0002, 10);
      expect(dirLight.shadow.normalBias).toBeCloseTo(baseNormal * 2, 10);
      expect(sceneLight.shadow.bias).toBeCloseTo(-0.0002, 10);
      expect(sceneLight.shadow.normalBias).toBeCloseTo(baseNormal * 2, 10);
      expect(consumeShadowUpdate()).toBe(true);

      syncGraphicsSettings(kit);
      expect(dirLight.shadow.bias).toBeCloseTo(-0.0002, 10);
      expect(dirLight.shadow.normalBias).toBeCloseTo(baseNormal * 2, 10);

      viewerSettings.shadowBiasScale = 0.1;
      syncGraphicsSettings(kit);
      expect(dirLight.shadow.bias).toBeCloseTo(-0.00001, 10);
      expect(dirLight.shadow.normalBias).toBeCloseTo(baseNormal * 0.1, 10);
    } finally {
      viewerSettings.shadowBiasScale = 1;
    }
  });

  it("leaves the map alone when neither shadow setting changed", () => {
    const kit = graphicsKit();
    kit.renderer.shadowMap.type = THREE.VSMShadowMap;
    viewerSettings.shadowMapType = "VSM";
    consumeShadowUpdate();

    syncGraphicsSettings(kit);

    expect(consumeShadowUpdate()).toBe(false);
  });

  it("scales the active environment intensity live from the stored base", () => {
    const kit = graphicsKit();
    kit.scene = new THREE.Scene();
    kit.scene.environment = new THREE.Texture();
    kit.sceneEnvBaseIntensity = 3;
    const previous = viewerSettings.envMapIntensity;
    try {
      viewerSettings.envMapIntensity = 0.5;
      syncGraphicsSettings(kit);
      expect(kit.scene.environmentIntensity).toBeCloseTo(1.5, 10);

      viewerSettings.envMapIntensity = 2;
      syncGraphicsSettings(kit);
      expect(kit.scene.environmentIntensity).toBeCloseTo(6, 10);
      expect(kit.sceneEnvBaseIntensity).toBe(3);
    } finally {
      viewerSettings.envMapIntensity = previous;
    }
  });
});

// Kit the scene-light builder can drive: the integrateKit fake plus the
// light fields the builder reads (the studio rig it replaces, the bookkeeping
// it owns).
function lightKit(): RendererKit {
  return Object.assign(integrateKit(), {
    sceneSize: 10,
    sceneCenter: new THREE.Vector3(),
    ambientLight: new THREE.AmbientLight(),
    dirLight: new THREE.DirectionalLight(),
    sceneLights: [] as THREE.Light[],
    sceneEnv: null,
    sceneEnvPath: null,
    baseEnvironment: null,
    stageLights: [],
  }) as unknown as RendererKit;
}

const LIGHT_SETTINGS: SceneLightSettings = {
  sceneLightScale: 1,
  shadowsEnabled: true,
  shadowMapSize: 2048,
  shadowBiasScale: 1,
  lightUnits: "raw",
};

// Row-major 4x4 in the USD row-vector convention (translation in the last row),
// the shape values.rs::world_transform produces. `rotationX` is degrees about X.
function transform(position: [number, number, number], rotationX = 0): number[] {
  const c = Math.cos(THREE.MathUtils.degToRad(rotationX));
  const s = Math.sin(THREE.MathUtils.degToRad(rotationX));
  return [1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, position[0], position[1], position[2], 1];
}

// three's ImageLoader attaches `load`/`error` listeners and assigns `src`. With
// `fail` the stub fires the error path, which a missing dome file takes.
function stubImageDocument(fail = false) {
  vi.stubGlobal("document", {
    createElementNS: () => {
      let onError: (() => void) | null = null;
      const image: any = {
        addEventListener: (name: string, fn: () => void) => {
          if (name === "error") onError = fn;
        },
        removeEventListener() {},
        setAttribute() {},
        style: {},
      };
      Object.defineProperty(image, "src", {
        set: () => {
          if (fail) queueMicrotask(() => onError?.());
        },
      });
      return image;
    },
  });
}

function stageLight(overrides: Partial<LightInfo>): LightInfo {
  return {
    path: "/Scene/L",
    kind: "sphere",
    intensity: 1,
    exposure: 0,
    color: [1, 1, 1],
    enabled: true,
    normalize: false,
    casts_shadow: false,
    ...overrides,
  } as LightInfo;
}

describe("sceneLightsActive", () => {
  it("keeps the studio rig until a stage light exists (auto)", () => {
    expect(sceneLightsActive("auto", [])).toBe(false);
    expect(sceneLightsActive("auto", [stageLight({})])).toBe(true);
  });

  it("honours the explicit modes", () => {
    // "scene" on a stage with no light authors no light: it renders dark.
    expect(sceneLightsActive("scene", [])).toBe(true);
    expect(sceneLightsActive("studio", [stageLight({})])).toBe(false);
  });

  it("ignores lights the stage marks invisible (auto)", () => {
    // A stage whose only light is off still lights from the studio rig: what a
    // user expects from "auto", and the invisible prim emits nothing anyway.
    expect(sceneLightsActive("auto", [stageLight({ enabled: false })])).toBe(false);
    // Naming the source explicitly still forces scene mode.
    expect(sceneLightsActive("scene", [stageLight({ enabled: false })])).toBe(true);
  });
});

describe("syncSceneLights", () => {
  afterEach(() => vi.unstubAllGlobals());

  // Blender, Maya and Houdini exports are Z-up: integrateScene stands the
  // group upright before it re-centres it, so a light's stage pose takes the
  // same rotation. Without it every light lands on the wrong axes.
  function zUpStage() {
    stageState.stageInfo = { ...stageState.stageInfo!, up_axis: "Z" } as any;
  }

  it("stands a Z-up stage's light upright before shifting it with the scene center", () => {
    zUpStage();
    const kit = lightKit();

    syncSceneLights(kit, [stageLight({ world_transform: transform([0, 3, 0]) })], LIGHT_SETTINGS);

    // USD (x, y, z) -> viewport (x, z, -y): three units up the stage's Y is
    // three units along the viewport's -Z.
    const [light] = kit.sceneLights;
    expect(light!.position.x).toBeCloseTo(0, 6);
    expect(light!.position.y).toBeCloseTo(0, 6);
    expect(light!.position.z).toBeCloseTo(-3, 6);

    // The scene box is measured after the rotation, so the centre is already
    // viewport-space: rotate first, then shift.
    kit.sceneCenter = new THREE.Vector3(0, 1, 0);
    syncSceneLights(kit, [stageLight({ world_transform: transform([0, 3, 0]) })], LIGHT_SETTINGS);

    expect(kit.sceneLights[0]!.position.x).toBeCloseTo(0, 6);
    expect(kit.sceneLights[0]!.position.y).toBeCloseTo(-1, 6);
    expect(kit.sceneLights[0]!.position.z).toBeCloseTo(-3, 6);
  });

  it("stands a Z-up stage's distant direction upright too", () => {
    zUpStage();
    const kit = lightKit();

    // rotateX(90) aims the light's -Z up the stage's Y; the up-axis rotation
    // carries that aim onto the viewport's -Z.
    syncSceneLights(
      kit,
      [stageLight({ kind: "distant", world_transform: transform([0, 3, 0], 90) })],
      LIGHT_SETTINGS,
    );

    const [light] = kit.sceneLights;
    expect(light!.position.x).toBeCloseTo(0, 6);
    expect(light!.position.y).toBeCloseTo(0, 6);
    expect(light!.position.z).toBeCloseTo(17, 5);
  });

  it("aims a distant light along its transform's forward axis", () => {
    const kit = lightKit();

    // rotateX(-60): the local -Z (forward) is (0, -0.866, -0.5), so the light
    // sits back along its aim at (0, 17.32, 10) and targets the stage center.
    syncSceneLights(
      kit,
      [stageLight({ kind: "distant", angle: 45, world_transform: transform([0, 0, 0], -60) })],
      LIGHT_SETTINGS,
    );

    const [light] = kit.sceneLights;
    expect(light!.position.x).toBeCloseTo(0, 6);
    expect(light!.position.y).toBeCloseTo(17.3205081, 5);
    expect(light!.position.z).toBeCloseTo(10, 5);
  });

  it("places a positional light at its world transform, shifted with the scene center", () => {
    const kit = lightKit();
    // integrateScene re-centers the geometry, so the transform's translation
    // must shift by the same center.
    kit.sceneCenter = new THREE.Vector3(0, 1, 0);

    syncSceneLights(kit, [stageLight({ world_transform: transform([0, 3, 0]) })], LIGHT_SETTINGS);

    expect(kit.sceneLights[0]!.position.toArray()).toEqual([0, 2, 0]);
  });

  it("orients a spot light from its transform's axes", () => {
    const kit = lightKit();

    syncSceneLights(
      kit,
      [
        stageLight({
          world_transform: transform([0, 3, 0], 90),
          shaping: { cone_angle: 45, cone_softness: 0 },
        }),
      ],
      LIGHT_SETTINGS,
    );

    const spot = kit.sceneLights[0] as THREE.SpotLight;
    expect(spot.position.toArray()).toEqual([0, 3, 0]);
    // forward is (0, 1, 0): the target sits one unit along it.
    expect(spot.target.position.x).toBeCloseTo(0, 10);
    expect(spot.target.position.y).toBeCloseTo(4, 10);
    expect(spot.target.position.z).toBeCloseTo(0, 10);
  });

  it("orients a rect light along its transform's forward axis", () => {
    const kit = lightKit();

    syncSceneLights(
      kit,
      [stageLight({ kind: "rect", width: 2, height: 1, world_transform: transform([-3, 2, 0], 90) })],
      LIGHT_SETTINGS,
    );

    const rect = kit.sceneLights[0] as THREE.RectAreaLight;
    expect(rect.position.toArray()).toEqual([-3, 2, 0]);
    // getWorldDirection is the object's +Z; a light emits down its -Z.
    const forward = rect.getWorldDirection(new THREE.Vector3()).negate();
    expect(forward.x).toBeCloseTo(0, 10);
    expect(forward.y).toBeCloseTo(1, 10);
    expect(forward.z).toBeCloseTo(0, 10);
  });

  it("falls back to the anchor for a light with no transform", () => {
    const kit = lightKit();

    syncSceneLights(kit, [stageLight({})], LIGHT_SETTINGS);

    expect(kit.sceneLights[0]!.position.toArray()).toEqual([6, 9, 6]);
  });

  it("writes the tone mapping exposure the scene branch would otherwise leave at 1.0", () => {
    const kit = lightKit();
    kit.renderer = { toneMappingExposure: 1 } as unknown as RendererKit["renderer"];
    const previous = viewerSettings.toneExposure;
    viewerSettings.toneExposure = 2.5;
    try {
      syncSceneLights(kit, [stageLight({})], LIGHT_SETTINGS);

      expect(kit.renderer.toneMappingExposure).toBe(2.5);
    } finally {
      viewerSettings.toneExposure = previous;
    }
  });

  it("sizes a scene light's shadow map from the viewer setting", () => {
    const kit = lightKit();

    syncSceneLights(kit, [stageLight({ kind: "distant", casts_shadow: true })], {
      ...LIGHT_SETTINGS,
      shadowMapSize: 4096,
    });

    const [light] = kit.sceneLights as THREE.DirectionalLight[];
    expect(light!.shadow.mapSize.width).toBe(4096);
    expect(light!.shadow.mapSize.height).toBe(4096);
    expect(light!.shadow.bias).toBeCloseTo(-0.0001, 10);
    // A double-sided zero-thickness prim sits at its own shadow-map depth: the
    // texel size is what keeps it off itself, so the normal bias tracks both.
    const texel = (2 * (kit.sceneSize! * 1.2)) / 4096;
    expect(light!.shadow.normalBias).toBeCloseTo(texel * 1.5, 10);
  });

  it("scales a scene light's shadow bias from the setting", () => {
    const kit = lightKit();

    syncSceneLights(kit, [stageLight({ kind: "distant", casts_shadow: true })], {
      ...LIGHT_SETTINGS,
      shadowBiasScale: 2,
    });

    const [light] = kit.sceneLights as THREE.DirectionalLight[];
    expect(light!.shadow.bias).toBeCloseTo(-0.0002, 10);
    const texel = (2 * (kit.sceneSize! * 1.2)) / 2048;
    expect(light!.shadow.normalBias).toBeCloseTo(texel * 1.5 * 2, 10);
  });

  it("disposes a removed light's shadow map, which Light.dispose() does not", () => {
    const kit = lightKit();
    syncSceneLights(kit, [stageLight({ casts_shadow: true })], LIGHT_SETTINGS);
    const light = kit.sceneLights[0] as THREE.PointLight;
    const map = { dispose: vi.fn() };
    light.shadow.map = map as unknown as THREE.WebGLRenderTarget;

    syncSceneLights(kit, [], LIGHT_SETTINGS);

    // The rig rebuilds on every slider tick: a leaked target per rebuild.
    expect(map.dispose).toHaveBeenCalled();
  });

  it("scales intensity by the exposure stops and the scene light scale", () => {
    const kit = lightKit();
    // f64 widened from f32, as the backend serializes it.
    syncSceneLights(kit, [stageLight({ intensity: 0.8999999761581421, exposure: 2 })], {
      ...LIGHT_SETTINGS,
      sceneLightScale: 0.5,
    });

    expect(kit.sceneLights[0]!.intensity).toBeCloseTo(0.9 * 4 * 0.5, 5);
  });

  it("converts scene lights with USD units and still applies the scene light scale", () => {
    const kit = lightKit();

    syncSceneLights(kit, [stageLight({ kind: "sphere", intensity: 2, exposure: 1, radius: 0.5 })], {
      ...LIGHT_SETTINGS,
      lightUnits: "usd",
      sceneLightScale: 0.5,
    });

    expect(kit.sceneLights[0]!.intensity).toBeCloseTo(4 * Math.PI * 0.5 ** 2 * 0.5, 10);
  });

  it("keeps raw legacy intensity when raw light units are selected", () => {
    const kit = lightKit();

    syncSceneLights(kit, [stageLight({ kind: "sphere", intensity: 2, exposure: 1, radius: 0.5 })], {
      ...LIGHT_SETTINGS,
      lightUnits: "raw",
      sceneLightScale: 0.5,
    });

    expect(kit.sceneLights[0]!.intensity).toBeCloseTo(4 * 0.5, 10);
  });

  it("converts an untextured dome to ambient radiance in USD units", () => {
    const kit = lightKit();

    syncSceneLights(kit, [stageLight({ kind: "dome", intensity: 2, exposure: 1 })], {
      ...LIGHT_SETTINGS,
      lightUnits: "usd",
      sceneLightScale: 0.5,
    });

    expect(kit.sceneLights[0]!.intensity).toBeCloseTo(4 * Math.PI * 0.5, 10);
  });

  it("converts a textured dome's environment intensity in USD units", () => {
    stubImageDocument();
    const kit = lightKit();

    syncSceneLights(
      kit,
      [stageLight({ kind: "dome", intensity: 2, exposure: 1, texture_file: "/tex/checker.png" })],
      { ...LIGHT_SETTINGS, lightUnits: "usd", sceneLightScale: 0.5 },
    );

    expect(kit.scene.environmentIntensity).toBeCloseTo(4 * 0.5, 10);
  });

  it("multiplies a textured dome's authored intensity by envMapIntensity without clobbering the base", () => {
    stubImageDocument();
    const kit = lightKit();
    const previous = viewerSettings.envMapIntensity;
    viewerSettings.envMapIntensity = 0.5;
    try {
      syncSceneLights(
        kit,
        [stageLight({ kind: "dome", intensity: 2, exposure: 1, texture_file: "/tex/checker.png" })],
        { ...LIGHT_SETTINGS, lightUnits: "usd", sceneLightScale: 0.5 },
      );

      expect(kit.sceneEnvBaseIntensity).toBeCloseTo(4 * 0.5, 10);
      expect(kit.scene.environmentIntensity).toBeCloseTo(4 * 0.5 * 0.5, 10);

      // A rig rebuild re-authors the base: it must stay the authored
      // intensity, not the already-scaled effective value.
      syncSceneLights(
        kit,
        [stageLight({ kind: "dome", intensity: 2, exposure: 1, texture_file: "/tex/checker.png" })],
        { ...LIGHT_SETTINGS, lightUnits: "usd", sceneLightScale: 0.5 },
      );
      expect(kit.sceneEnvBaseIntensity).toBeCloseTo(4 * 0.5, 10);
      expect(kit.scene.environmentIntensity).toBeCloseTo(4 * 0.5 * 0.5, 10);
    } finally {
      viewerSettings.envMapIntensity = previous;
    }
  });

  it("carries the authored color", () => {
    const kit = lightKit();

    syncSceneLights(kit, [stageLight({ color: [0.8999999761581421, 0.2, 0.1] })], LIGHT_SETTINGS);

    expect(kit.sceneLights[0]!.color.r).toBeCloseTo(0.9, 5);
    expect(kit.sceneLights[0]!.color.g).toBeCloseTo(0.2, 5);
  });

  it("maps a sphere or disk light to a point light", () => {
    for (const kind of ["sphere", "disk"] as const) {
      const kit = lightKit();

      syncSceneLights(kit, [stageLight({ kind, radius: 0.5 })], LIGHT_SETTINGS);

      expect(kit.sceneLights[0]).toBeInstanceOf(THREE.PointLight);
    }
  });

  it("maps a shaped sphere or disk light to a spot light", () => {
    const kit = lightKit();

    syncSceneLights(kit, [stageLight({ shaping: { cone_angle: 45, cone_softness: 0.5 } })], LIGHT_SETTINGS);

    const light = kit.sceneLights[0] as THREE.SpotLight;
    expect(light).toBeInstanceOf(THREE.SpotLight);
    expect(light.angle).toBeCloseTo(Math.PI / 4, 10);
    expect(light.penumbra).toBeCloseTo(0.5, 10);
  });

  it("maps a rect light to a rect area light with its authored size", () => {
    const kit = lightKit();

    syncSceneLights(
      kit,
      [stageLight({ kind: "rect", width: 4, height: 2, casts_shadow: true })],
      LIGHT_SETTINGS,
    );

    const light = kit.sceneLights[0] as THREE.RectAreaLight;
    expect(light).toBeInstanceOf(THREE.RectAreaLight);
    expect(light.width).toBeCloseTo(4, 5);
    expect(light.height).toBeCloseTo(2, 5);
    // three has no rect-area shadow: casts_shadow cannot be honoured.
    expect(light.castShadow).toBe(false);
  });

  it("maps a cylinder light to a point light", () => {
    const kit = lightKit();

    syncSceneLights(kit, [stageLight({ kind: "cylinder", length: 2, radius: 0.5 })], LIGHT_SETTINGS);

    expect(kit.sceneLights[0]).toBeInstanceOf(THREE.PointLight);
  });

  it("maps a plain dome light to one ambient light with the dome color", () => {
    const kit = lightKit();

    syncSceneLights(kit, [stageLight({ kind: "dome", color: [0.5, 0.6, 0.7] })], LIGHT_SETTINGS);

    const [light] = kit.sceneLights;
    expect(light).toBeInstanceOf(THREE.AmbientLight);
    expect(light!.color.g).toBeCloseTo(0.6, 5);
  });

  it("maps a textured dome light to the scene environment, not a light", () => {
    stubImageDocument();
    const kit = lightKit();

    syncSceneLights(kit, [stageLight({ kind: "dome", texture_file: "/tex/checker.png" })], LIGHT_SETTINGS);

    expect(kit.sceneLights).toHaveLength(0);
    expect((kit.scene.environment as THREE.Texture).mapping).toBe(THREE.EquirectangularReflectionMapping);
  });

  it("reads an image dome as sRGB and an EXR dome as linear", () => {
    stubImageDocument();
    const kit = lightKit();

    syncSceneLights(kit, [stageLight({ kind: "dome", texture_file: "/tex/checker.png" })], LIGHT_SETTINGS);
    expect(kit.sceneEnv!.colorSpace).toBe(THREE.SRGBColorSpace);

    syncSceneLights(kit, [stageLight({ kind: "dome", texture_file: "/tex/sky.exr" })], LIGHT_SETTINGS);
    expect(kit.sceneEnv!.colorSpace).toBe(THREE.NoColorSpace);
  });

  it("loads an .exr dome through the EXR loader", () => {
    const load = vi.spyOn(EXRLoader.prototype, "load").mockImplementation(() => new THREE.DataTexture());
    try {
      const kit = lightKit();

      syncSceneLights(kit, [stageLight({ kind: "dome", texture_file: "/tex/sky.exr" })], LIGHT_SETTINGS);

      expect(load).toHaveBeenCalledTimes(1);
      expect(load.mock.calls[0]![0]).toBe("asset:///tex/sky.exr");
      expect(kit.sceneEnv).toBeInstanceOf(THREE.DataTexture);
      expect(kit.sceneEnv!.mapping).toBe(THREE.EquirectangularReflectionMapping);
      expect(kit.sceneEnv!.colorSpace).toBe(THREE.NoColorSpace);
      expect(kit.scene.environment).toBe(kit.sceneEnv);
    } finally {
      load.mockRestore();
    }
  });

  it("gives up the environment when an .exr dome cannot be read", async () => {
    const load = vi
      .spyOn(EXRLoader.prototype, "load")
      .mockImplementation((_url, _onLoad, _onProgress, onError) => {
        queueMicrotask(() => onError?.(new Error("missing")));
        return new THREE.DataTexture();
      });
    try {
      const kit = lightKit();

      syncSceneLights(kit, [stageLight({ kind: "dome", texture_file: "/tex/missing.exr" })], LIGHT_SETTINGS);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(kit.sceneEnv).toBeNull();
      expect(kit.scene.environment).toBeNull();
    } finally {
      load.mockRestore();
    }
  });

  it("keeps the dome texture across a rebuild of the same file", () => {
    stubImageDocument();
    const kit = lightKit();
    syncSceneLights(kit, [stageLight({ kind: "dome", texture_file: "/tex/steady.png" })], LIGHT_SETTINGS);
    const first = kit.sceneEnv!;
    const dispose = vi.spyOn(first, "dispose");

    // A scale-slider tick rebuilds the rig: re-fetching and re-disposing the
    // same file would blank the environment on every tick.
    syncSceneLights(kit, [stageLight({ kind: "dome", texture_file: "/tex/steady.png" })], {
      ...LIGHT_SETTINGS,
      sceneLightScale: 4,
    });

    expect(kit.sceneEnv).toBe(first);
    expect(dispose).not.toHaveBeenCalled();
    expect(kit.scene.environment).toBe(first);
  });

  it("disposes the first dome texture when a second file replaces it", () => {
    stubImageDocument();
    const kit = lightKit();
    syncSceneLights(kit, [stageLight({ kind: "dome", texture_file: "/tex/first.png" })], LIGHT_SETTINGS);
    const first = kit.sceneEnv!;
    const dispose = vi.spyOn(first, "dispose");

    syncSceneLights(kit, [stageLight({ kind: "dome", texture_file: "/tex/second.png" })], LIGHT_SETTINGS);

    expect(dispose).toHaveBeenCalled();
    expect(kit.sceneEnv).not.toBe(first);
  });

  it("gives up the environment when the dome file cannot be read", async () => {
    stubImageDocument(true);
    const kit = lightKit();
    kit.baseEnvironment = new THREE.Texture();

    syncSceneLights(kit, [stageLight({ kind: "dome", texture_file: "/tex/missing.png" })], LIGHT_SETTINGS);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Fail-soft: the stage still renders, but the studio IBL is not the light
    // the stage authored — a broken dome leaves it with none.
    expect(kit.sceneEnv).toBeNull();
    expect(kit.scene.environment).toBeNull();
  });

  it("keeps the studio environment in Auto when a non-dome light is the only light", () => {
    const kit = lightKit();
    kit.baseEnvironment = new THREE.Texture();
    kit.scene.environmentIntensity = 0.25;

    syncSceneLights(kit, [stageLight({ kind: "distant" })], { ...LIGHT_SETTINGS, lightingSource: "auto" });

    // Auto keeps the studio IBL when the stage authors no DomeLight.
    expect(kit.scene.environment).toBe(kit.baseEnvironment);
    expect(kit.scene.environmentIntensity).toBe(1);
  });

  it("scales the Auto fallback studio environment by envMapIntensity", () => {
    const kit = lightKit();
    kit.baseEnvironment = new THREE.Texture();
    const previous = viewerSettings.envMapIntensity;
    viewerSettings.envMapIntensity = 0.5;
    try {
      syncSceneLights(kit, [stageLight({ kind: "distant" })], { ...LIGHT_SETTINGS, lightingSource: "auto" });

      expect(kit.scene.environment).toBe(kit.baseEnvironment);
      expect(kit.sceneEnvBaseIntensity).toBe(1);
      expect(kit.scene.environmentIntensity).toBeCloseTo(0.5, 10);
    } finally {
      viewerSettings.envMapIntensity = previous;
    }
  });

  it("leaves the environment null in explicit Scene when there is no dome", () => {
    const kit = lightKit();
    kit.baseEnvironment = new THREE.Texture();
    kit.scene.environment = kit.baseEnvironment;

    syncSceneLights(kit, [stageLight({ kind: "distant" })], { ...LIGHT_SETTINGS, lightingSource: "scene" });

    // Explicit Scene is the pure no-studio-fill mode.
    expect(kit.scene.environment).toBeNull();
  });

  it("keeps legacy no-environment behavior when lightingSource is missing", () => {
    const kit = lightKit();
    kit.baseEnvironment = new THREE.Texture();
    kit.scene.environment = kit.baseEnvironment;

    syncSceneLights(kit, [stageLight({ kind: "distant" })], LIGHT_SETTINGS);

    expect(kit.scene.environment).toBeNull();
  });

  it("uses the authored dome texture instead of the studio environment in Auto", () => {
    stubImageDocument();
    const kit = lightKit();
    kit.baseEnvironment = new THREE.Texture();
    kit.scene.environment = kit.baseEnvironment;

    syncSceneLights(kit, [stageLight({ kind: "dome", texture_file: "/tex/auto.png" })], {
      ...LIGHT_SETTINGS,
      lightingSource: "auto",
    });

    expect(kit.scene.environment).toBe(kit.sceneEnv);
    expect(kit.scene.environment).not.toBe(kit.baseEnvironment);
  });

  it("does not fall back to the studio environment for an untextured dome in Auto", () => {
    const kit = lightKit();
    kit.baseEnvironment = new THREE.Texture();
    kit.scene.environment = kit.baseEnvironment;

    syncSceneLights(kit, [stageLight({ kind: "dome", color: [0.5, 0.6, 0.7] })], {
      ...LIGHT_SETTINGS,
      lightingSource: "auto",
    });

    // The untextured dome authors its own ambient fill; no studio IBL is added.
    expect(kit.scene.environment).toBeNull();
  });

  it("restores the studio environment when Auto scene lights are cleared", () => {
    const kit = lightKit();
    kit.baseEnvironment = new THREE.Texture();

    syncSceneLights(kit, [stageLight({ kind: "distant" })], { ...LIGHT_SETTINGS, lightingSource: "auto" });
    expect(kit.scene.environment).toBe(kit.baseEnvironment);

    clearSceneLights(kit);

    expect(kit.scene.environment).toBe(kit.baseEnvironment);
    expect(kit.scene.environmentIntensity).toBe(1);
  });

  it("scales the studio base environment intensity by envMapIntensity", () => {
    const kit = lightKit();
    kit.baseEnvironment = new THREE.Texture();
    kit.sceneEnvBaseIntensity = 4;
    const previous = viewerSettings.envMapIntensity;
    viewerSettings.envMapIntensity = 2;
    try {
      clearSceneLights(kit);

      expect(kit.scene.environment).toBe(kit.baseEnvironment);
      expect(kit.sceneEnvBaseIntensity).toBe(1);
      expect(kit.scene.environmentIntensity).toBeCloseTo(2, 10);
    } finally {
      viewerSettings.envMapIntensity = previous;
    }
  });

  it("leaves a lightless stage in scene mode with no environment", () => {
    const kit = lightKit();
    kit.baseEnvironment = new THREE.Texture();
    // The studio view starts on this environment (RendererKit's setup).
    kit.scene.environment = kit.baseEnvironment;

    // Explicit "scene" (and legacy settings with no lightingSource)
    // leaves a lightless stage dark; Auto keeps the studio environment as a
    // fallback when no dome is enabled.
    syncSceneLights(kit, [], LIGHT_SETTINGS);

    expect(kit.scene.environment).toBeNull();
  });

  it("gives the studio environment back on the way out of scene mode", () => {
    stubImageDocument();
    const kit = lightKit();
    kit.baseEnvironment = new THREE.Texture();

    syncSceneLights(kit, [stageLight({ kind: "dome", texture_file: "/tex/checker.png" })], LIGHT_SETTINGS);
    expect(kit.scene.environment).toBe(kit.sceneEnv);

    clearSceneLights(kit);

    expect(kit.scene.environment).toBe(kit.baseEnvironment);
  });

  it("gives the studio environment back when scene mode authored none", () => {
    const kit = lightKit();
    kit.baseEnvironment = new THREE.Texture();

    syncSceneLights(kit, [], LIGHT_SETTINGS);
    expect(kit.scene.environment).toBeNull();

    clearSceneLights(kit);

    expect(kit.scene.environment).toBe(kit.baseEnvironment);
  });

  it("leaves the background alone in scene mode", () => {
    const kit = lightKit();
    const background = new THREE.Color(0x101010);
    kit.scene.background = background;

    syncSceneLights(kit, [], LIGHT_SETTINGS);

    expect(kit.scene.background).toBe(background);
  });

  it("skips a light the stage marks invisible", () => {
    const kit = lightKit();

    syncSceneLights(kit, [stageLight({ enabled: false })], LIGHT_SETTINGS);

    expect(kit.sceneLights).toHaveLength(0);
  });

  it("casts shadows only for a shadow-capable type the light asks for", () => {
    const shadowCapable = [
      stageLight({ path: "/d", kind: "distant", casts_shadow: true }),
      stageLight({ path: "/p", casts_shadow: true }),
      stageLight({
        path: "/s",
        casts_shadow: true,
        shaping: { cone_angle: 30, cone_softness: 0 },
      }),
    ];
    const kit = lightKit();

    syncSceneLights(kit, shadowCapable, LIGHT_SETTINGS);

    expect(kit.sceneLights.map((l) => l.castShadow)).toEqual([true, true, true]);
  });

  it("casts no shadow when the light does not ask for one", () => {
    const kit = lightKit();

    syncSceneLights(kit, [stageLight({ casts_shadow: false })], LIGHT_SETTINGS);

    expect(kit.sceneLights[0]!.castShadow).toBe(false);
  });

  it("casts no shadow when the shadows setting is off", () => {
    const kit = lightKit();

    syncSceneLights(kit, [stageLight({ casts_shadow: true })], {
      ...LIGHT_SETTINGS,
      shadowsEnabled: false,
    });

    expect(kit.sceneLights[0]!.castShadow).toBe(false);
  });

  it("replaces the studio rig and rebuilds in place", () => {
    const kit = lightKit();
    consumeShadowUpdate();

    syncSceneLights(kit, [stageLight({})], LIGHT_SETTINGS);

    expect(kit.ambientLight!.visible).toBe(false);
    expect(kit.dirLight!.visible).toBe(false);
    expect(consumeShadowUpdate()).toBe(true);

    // Second run (a settings change): the old light goes, no duplicate stays.
    syncSceneLights(kit, [stageLight({ intensity: 2 })], LIGHT_SETTINGS);

    expect(kit.sceneLights).toHaveLength(1);
    expect(kit.scene.children).toHaveLength(1);
  });

  it("restores the studio rig when the scene lights are cleared", () => {
    const kit = lightKit();
    syncSceneLights(kit, [stageLight({})], LIGHT_SETTINGS);

    clearSceneLights(kit);

    expect(kit.sceneLights).toHaveLength(0);
    expect(kit.scene.children).toHaveLength(0);
    expect(kit.ambientLight!.visible).toBe(true);
    expect(kit.dirLight!.visible).toBe(true);
  });

  it("restores the studio rig after a lightless stage in scene mode", () => {
    // The regression: "scene" on a stage with no light authors no light and
    // hides the rig on purpose. Clearing returned early (nothing to dispose)
    // and left the viewport permanently black back in auto or studio.
    const kit = lightKit();
    syncSceneLights(kit, [], LIGHT_SETTINGS);
    expect(kit.ambientLight!.visible).toBe(false);
    expect(kit.dirLight!.visible).toBe(false);

    clearSceneLights(kit);

    expect(kit.ambientLight!.visible).toBe(true);
    expect(kit.dirLight!.visible).toBe(true);
  });

  it("restores the environment and the rig after a textured dome (scene -> studio)", () => {
    stubImageDocument();
    const kit = lightKit();
    kit.baseEnvironment = new THREE.Texture();
    syncSceneLights(kit, [stageLight({ kind: "dome", texture_file: "/tex/leave.png" })], LIGHT_SETTINGS);
    const env = kit.sceneEnv!;
    const dispose = vi.spyOn(env, "dispose");
    expect(kit.scene.environment).toBe(env);

    clearSceneLights(kit);

    expect(dispose).toHaveBeenCalled();
    expect(kit.sceneEnv).toBeNull();
    expect(kit.scene.environment).toBe(kit.baseEnvironment);
    expect(kit.scene.environmentIntensity).toBe(1);
    expect(kit.ambientLight!.visible).toBe(true);
    expect(kit.dirLight!.visible).toBe(true);
  });

  it("leaves the rig untouched when there is nothing to clear", () => {
    // Auto with no lights: byte-identical to the studio rig.
    const kit = lightKit();
    consumeShadowUpdate();

    clearSceneLights(kit);

    expect(kit.ambientLight!.visible).toBe(true);
    expect(kit.dirLight!.visible).toBe(true);
    expect(consumeShadowUpdate()).toBe(false);
  });
});

describe("loadRustScene progress", () => {
  it("clears the bar when the load rejects after texture handoff", async () => {
    const spy = vi
      .spyOn(renderState, "loadRenderScene")
      .mockImplementation(async (_start, _fallbacks, _onProgress, onTextureProgress) => {
        onTextureProgress?.({ done: 0, total: 4 });
        throw new Error("boom");
      });

    const kit = { scene: new THREE.Scene(), animationProgress: 0 } as unknown as RendererKit;
    await expect(loadRustScene(kit)).rejects.toThrow("boom");

    expect(loadOrchestrator.loadingProgress).toBeNull();
    spy.mockRestore();
  });
});

// A single triangle batch frame (layout: geometryDecoder) for one path.
function triangleBatch(): ArrayBuffer {
  const geometry = new ArrayBuffer(20 + 9 * 4 + 3 * 4);
  const frame = new DataView(geometry);
  frame.setUint32(0, 0x55534442, true);
  frame.setUint32(4, 1, true);
  frame.setUint32(8, 3, true);
  frame.setUint32(12, 3, true);
  new Float32Array(geometry, 20, 9).set([-1, 0, 0, 1, 0, 0, 0, 1, 0]);
  new Uint32Array(geometry, 20 + 36, 3).set([0, 1, 2]);
  const buffer = new ArrayBuffer(12 + 8 + ((geometry.byteLength + 3) & ~3));
  const batch = new DataView(buffer);
  batch.setUint32(0, 0x55534247, true);
  batch.setUint32(4, 1, true);
  batch.setUint32(8, 1, true);
  batch.setUint32(12, 0, true);
  batch.setUint32(16, geometry.byteLength, true);
  new Uint8Array(buffer, 20, geometry.byteLength).set(new Uint8Array(geometry));
  return buffer;
}

describe("texture attach gate", () => {
  it("opens the attach gate on the first drawn frame, not on a tick that draws nothing", async () => {
    const drawFrame = () =>
      renderWithShadowUpdate(
        {
          render: () => {},
          shadowMap: { autoUpdate: false, needsUpdate: false },
        } as unknown as THREE.WebGLRenderer,
        new THREE.Scene(),
        new THREE.PerspectiveCamera(),
      );
    const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    const loadSpy = vi
      .spyOn(THREE.TextureLoader.prototype, "load")
      .mockImplementation((_url, onLoad?: (texture: THREE.Texture<HTMLImageElement>) => void) => {
        const texture = new THREE.Texture<HTMLImageElement>();
        onLoad?.(texture);
        return texture;
      });
    const waitSpy = vi.spyOn(textureAttachPacer, "wait").mockResolvedValue(undefined);
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    mockedInvoke.mockImplementation((async (cmd: string, args: any) => {
      if (cmd === "get_scene_manifest")
        return [
          {
            path: "/Scene/Ball",
            name: "Ball",
            type_name: "Mesh",
            has_geometry: true,
            animated: false,
            geometry_animated: false,
            material: "/Scene/Looks/Ball",
            double_sided: false,
            instances: [],
            transform: identity,
            visible: true,
            children: [],
          },
        ];
      if (cmd === "get_geometry_batch") return triangleBatch();
      if (cmd === "get_material_data")
        return {
          name: args.path,
          surface: {
            diffuse_color: null,
            roughness: null,
            metallic: null,
            opacity: null,
            normal: null,
            textures: [{ input: "diffuseColor", file_path: "/Textures/tex.png", st_primvar: "st" }],
          },
        };
      if (cmd === "get_time_codes" || cmd === "get_audio_sources") return [];
      if (cmd === "get_stage_lights" || cmd === "get_stage_cameras") return [];
      throw new Error(`unexpected command: ${cmd}`);
    }) as any);
    try {
      const group = await renderState.loadRenderScene();
      expect(group).toBeTruthy();
      await flush();
      let material: THREE.MeshPhysicalMaterial | null = null;
      group!.traverse((object) => {
        if (material === null && (object as THREE.Mesh).isMesh)
          material = (object as THREE.Mesh).material as THREE.MeshPhysicalMaterial;
      });
      // Built and decoded, but not attached before the scene is integrated.
      expect(material!.map).toBeNull();
      expect(waitSpy).not.toHaveBeenCalled();

      const kit = integrateKit();
      integrateScene(kit, group!);
      // A tick that draws nothing (maxFps throttle) presents nothing: no open.
      await flush();
      expect(material!.map).toBeNull();

      // The first drawn frame presents the fallback scene and opens the gate.
      drawFrame();
      await flush();
      expect(waitSpy).toHaveBeenCalledTimes(1);
      expect(material!.map).toBeTruthy();
    } finally {
      clearRenderCaches();
      loadSpy.mockRestore();
      waitSpy.mockRestore();
    }
  });
});

describe("syncGraphicsSettings reactivity", () => {
  it("reads loadedGroup so $effect subscribers rerun on rebuilt scenes", () => {
    const baseGroup = new THREE.Group();
    const kit = {
      renderer: null,
      scene: null,
      sceneSize: 10,
      dirLight: null,
      sceneLights: [],
      loadedGroup: baseGroup,
    } as unknown as RendererKit;
    let groupReads = 0;
    Object.defineProperty(kit, "loadedGroup", {
      get() {
        groupReads++;
        return baseGroup;
      },
      configurable: true,
    });

    syncGraphicsSettings(kit);

    expect(groupReads).toBeGreaterThanOrEqual(1);
  });
});

describe("syncStageSelectionBox", () => {
  function selectionViewer() {
    const loadedGroup = new THREE.Group();
    const boxNode = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    boxNode.name = "/World/Box";
    loadedGroup.add(boxNode);
    const otherNode = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    otherNode.name = "/World/Other";
    loadedGroup.add(otherNode);
    const viewer = {
      scene: new THREE.Scene(),
      loadedGroup,
      selectedNode: null as THREE.Object3D | null,
      selectionHelper: null as THREE.Box3Helper | null,
    };
    return { viewer, boxNode, otherNode };
  }

  it("binds a valid path and is idempotent for the same node", () => {
    const { viewer, boxNode } = selectionViewer();

    syncStageSelectionBox(viewer, "/World/Box");
    expect(viewer.selectedNode).toBe(boxNode);
    const firstHelper = viewer.selectionHelper;
    expect(firstHelper).not.toBeNull();
    expect(firstHelper!.box.isEmpty()).toBe(false);

    syncStageSelectionBox(viewer, "/World/Box");
    expect(viewer.selectionHelper).toBe(firstHelper);
  });

  it("switches node, clears on null, and honors a custom resolver", () => {
    const { viewer, otherNode } = selectionViewer();

    syncStageSelectionBox(viewer, "/World/Box");
    syncStageSelectionBox(viewer, "/World/Other");
    expect(viewer.selectedNode).toBe(otherNode);
    expect(viewer.selectionHelper).not.toBeNull();

    syncStageSelectionBox(viewer, null);
    expect(viewer.selectedNode).toBeNull();
    expect(viewer.selectionHelper).toBeNull();

    const fresh = selectionViewer();
    const resolve = vi.fn(() => otherNode);
    syncStageSelectionBox(fresh.viewer, "/Custom/Path", resolve);
    expect(resolve).toHaveBeenCalledWith("/Custom/Path");
    expect(fresh.viewer.selectedNode).toBe(otherNode);
    expect(fresh.viewer.selectionHelper).not.toBeNull();
  });
});

describe("applyCameraView", () => {
  type CameraView = { position: number[]; target: number[]; fov: number } | null;

  function callApplyCameraView(viewer: RendererKit, view: CameraView): void {
    const fn = (
      sceneLoadNs as unknown as {
        applyCameraView?: (v: RendererKit, view: CameraView) => void;
      }
    ).applyCameraView;
    if (typeof fn !== "function") throw new Error("applyCameraView export missing");
    fn(viewer, view);
  }

  it("restores the camera, target and fov and syncs the orbit pivot", () => {
    const resetPivot = vi.fn();
    const kit = Object.assign(integrateKit(), { resetOrbitPivotToTarget: resetPivot });

    callApplyCameraView(kit, { position: [10, 20, 30], target: [4, 5, 6], fov: 60 });

    expect(kit.camera.position.toArray()).toEqual([10, 20, 30]);
    expect(kit.controls.target.toArray()).toEqual([4, 5, 6]);
    expect(kit.fov).toBe(60);
    expect(kit.camera.fov).toBe(60);
    expect(kit.controls.update).toHaveBeenCalled();
    expect(resetPivot).toHaveBeenCalledTimes(1);
  });

  it("ignores a null view without touching the camera or orbit pivot", () => {
    const resetPivot = vi.fn();
    const kit = Object.assign(integrateKit(), { resetOrbitPivotToTarget: resetPivot });
    kit.camera.position.set(1, 2, 3);
    kit.controls.target.set(4, 5, 6);
    kit.camera.fov = 45;

    callApplyCameraView(kit, null);

    expect(kit.camera.position.toArray()).toEqual([1, 2, 3]);
    expect(kit.controls.target.toArray()).toEqual([4, 5, 6]);
    expect(kit.camera.fov).toBe(45);
    expect(kit.controls.update).not.toHaveBeenCalled();
    expect(resetPivot).not.toHaveBeenCalled();
  });

  it("refreshSceneAfterEdit full rebuild re-syncs the orbit pivot to the restored target", async () => {
    const seenPositions: number[][] = [];
    const resetPivot = vi.fn(() => {
      seenPositions.push(kit.camera.position.toArray());
    });
    const kit = Object.assign(integrateKit(), { resetOrbitPivotToTarget: resetPivot });
    const oldGroup = new THREE.Group();
    kit.loadedGroup = oldGroup;
    kit.scene!.add(oldGroup);
    kit.camera.position.set(3, 4, 5);
    kit.controls.target.set(1, 2, 3);
    kit.camera.fov = 50;
    const refreshSpy = vi.spyOn(renderState, "refreshAfterEdit").mockResolvedValue(true);
    const loadSpy = vi
      .spyOn(renderState, "loadRenderScene")
      .mockResolvedValue(namedGroup("/Scene/Shape").group);

    try {
      const rebuilt = await refreshSceneAfterEdit(kit, ["/"]);

      expect(rebuilt).toBe(true);
      // Once after framing inside integrateScene, once after the view restore.
      expect(resetPivot).toHaveBeenCalledTimes(2);
      expect(seenPositions[seenPositions.length - 1]).toEqual([3, 4, 5]);
    } finally {
      refreshSpy.mockRestore();
      loadSpy.mockRestore();
    }
  });
});

describe("multi selection boxes", () => {
  type MultiSelectionViewer = {
    scene: THREE.Scene;
    loadedGroup: THREE.Group;
    selectedNode: THREE.Object3D | null;
    selectionHelper: THREE.Box3Helper | null;
    selectionNodes?: THREE.Object3D[];
    selectionHelpers?: THREE.Box3Helper[];
  };

  function callBindSelectionBoxes(
    viewer: MultiSelectionViewer,
    nodes: THREE.Object3D[],
    primary?: THREE.Object3D | null,
  ): void {
    const fn = (
      sceneIntegrationNs as unknown as {
        bindSelectionBoxes?: (
          v: MultiSelectionViewer,
          n: THREE.Object3D[],
          p?: THREE.Object3D | null,
        ) => void;
      }
    ).bindSelectionBoxes;
    if (typeof fn !== "function") throw new Error("bindSelectionBoxes export missing");
    fn(viewer, nodes, primary);
  }

  function callSyncStageSelectionBoxes(
    viewer: MultiSelectionViewer,
    paths: string[],
    primaryPath: string | null,
    resolveNode?: (path: string) => THREE.Object3D | null,
  ): void {
    const fn = (
      sceneIntegrationNs as unknown as {
        syncStageSelectionBoxes?: (
          v: MultiSelectionViewer,
          p: string[],
          primary: string | null,
          resolve?: (path: string) => THREE.Object3D | null,
        ) => void;
      }
    ).syncStageSelectionBoxes;
    if (typeof fn !== "function") throw new Error("syncStageSelectionBoxes export missing");
    fn(viewer, paths, primaryPath, resolveNode);
  }

  function multiViewer() {
    const scene = new THREE.Scene();
    const loadedGroup = new THREE.Group();
    const nodeA = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    nodeA.name = "/World/A";
    loadedGroup.add(nodeA);
    const nodeB = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    nodeB.name = "/World/B";
    nodeB.position.set(8, 0, 0);
    loadedGroup.add(nodeB);
    const viewer: MultiSelectionViewer = {
      scene,
      loadedGroup,
      selectedNode: null,
      selectionHelper: null,
    };
    const resolve = (path: string) => viewer.loadedGroup.getObjectByName(path) ?? null;
    return { viewer, scene, loadedGroup, nodeA, nodeB, resolve };
  }

  it("draws one box per selected object instead of one union box", () => {
    const { viewer, scene, nodeA, nodeB } = multiViewer();

    callSyncStageSelectionBoxes(viewer, ["/World/A", "/World/B"], "/World/A");

    const helpers = viewer.selectionHelpers ?? [];
    expect(helpers).toHaveLength(2);
    for (const h of helpers) expect(scene.children).toContain(h);
    expect(viewer.selectedNode).toBe(nodeA);
    expect(viewer.selectionHelper).toBe(helpers[0]);
    expect(helpers[0].box.min.x).toBeCloseTo(-1, 6);
    expect(helpers[0].box.max.x).toBeCloseTo(1, 6);
    expect(helpers[1].box.min.x).toBeCloseTo(7.5, 6);
    expect(helpers[1].box.max.x).toBeCloseTo(8.5, 6);
    expect(nodeA).not.toBe(nodeB);
  });

  it("orders the primary node first when its path is not first in the list", () => {
    const { viewer, nodeB } = multiViewer();

    callSyncStageSelectionBoxes(viewer, ["/World/A", "/World/B"], "/World/B");

    expect(viewer.selectedNode).toBe(nodeB);
    expect(viewer.selectionHelpers ?? []).toHaveLength(2);
    expect(viewer.selectionHelper?.box.min.x).toBeCloseTo(7.5, 6);
    expect(viewer.selectionHelper?.box.max.x).toBeCloseTo(8.5, 6);
  });

  it("keeps the same helper references on an identical re-sync", () => {
    const { viewer, scene, resolve } = multiViewer();
    const resolver = vi.fn(resolve);

    callSyncStageSelectionBoxes(viewer, ["/World/A", "/World/B"], "/World/A", resolver);
    const firstHelpers = [...(viewer.selectionHelpers ?? [])];
    const sceneChildren = scene.children.length;
    expect(resolver).toHaveBeenCalledTimes(2);

    callSyncStageSelectionBoxes(viewer, ["/World/A", "/World/B"], "/World/A", resolver);

    expect(viewer.selectionHelpers?.[0]).toBe(firstHelpers[0]);
    expect(viewer.selectionHelpers?.[1]).toBe(firstHelpers[1]);
    expect(scene.children.length).toBe(sceneChildren);
    expect(resolver).toHaveBeenCalledTimes(4);
  });

  it("rebinds and removes stale helpers when the selection set changes", () => {
    const { viewer, scene } = multiViewer();

    callSyncStageSelectionBoxes(viewer, ["/World/A", "/World/B"], "/World/A");
    const oldHelpers = [...(viewer.selectionHelpers ?? [])];

    callSyncStageSelectionBoxes(viewer, ["/World/A"], "/World/A");

    expect(viewer.selectionHelpers ?? []).toHaveLength(1);
    expect(viewer.selectionNodes ?? []).toHaveLength(1);
    for (const h of oldHelpers) {
      expect(scene.children).not.toContain(h);
      expect(h.parent).toBeNull();
    }
    expect(scene.children).toContain(viewer.selectionHelpers![0]);
  });

  it("clears every helper and selection field on deselect", () => {
    const { viewer, scene } = multiViewer();

    callSyncStageSelectionBoxes(viewer, ["/World/A", "/World/B"], "/World/A");
    callSyncStageSelectionBoxes(viewer, [], null);

    expect(viewer.selectionHelpers).toEqual([]);
    expect(viewer.selectionNodes).toEqual([]);
    expect(viewer.selectionHelper).toBeNull();
    expect(viewer.selectedNode).toBeNull();
    expect(scene.children).toHaveLength(0);
  });

  it("skips an unresolved path and boxes only the resolved node", () => {
    const { viewer, nodeA } = multiViewer();
    const resolve = vi.fn((path: string) => (path === "/World/B" ? null : nodeA));

    callSyncStageSelectionBoxes(viewer, ["/World/A", "/World/B"], "/World/A", resolve);

    expect(viewer.selectionHelpers ?? []).toHaveLength(1);
    expect(viewer.selectionNodes ?? []).toEqual([nodeA]);
    expect(viewer.selectionHelper?.box.min.x).toBeCloseTo(-1, 6);
    expect(viewer.selectionHelper?.box.max.x).toBeCloseTo(1, 6);
  });

  it("bindSelectionBoxes defaults the primary to the first node", () => {
    const { viewer, nodeA } = multiViewer();

    callBindSelectionBoxes(viewer, [nodeA, viewer.loadedGroup.getObjectByName("/World/B")!]);

    expect(viewer.selectedNode).toBe(nodeA);
    expect(viewer.selectionHelpers ?? []).toHaveLength(2);
    expect(viewer.selectionHelper).toBe(viewer.selectionHelpers![0]);
  });

  it("bindSelectionBox sets one helper and clears all helpers on null", () => {
    const { viewer, nodeA } = multiViewer();

    bindSelectionBox(viewer, nodeA);
    expect(viewer.selectedNode).toBe(nodeA);
    expect(viewer.selectionHelpers ?? []).toHaveLength(1);

    bindSelectionBox(viewer, null);
    expect(viewer.selectedNode).toBeNull();
    expect(viewer.selectionHelpers ?? []).toHaveLength(0);
    expect(viewer.selectionHelper).toBeNull();
  });

  it("(control) legacy bindSelectionBox still binds and clears the primary helper", () => {
    const { viewer, scene, nodeA } = multiViewer();

    bindSelectionBox(viewer, nodeA);
    expect(viewer.selectedNode).toBe(nodeA);
    expect(viewer.selectionHelper).not.toBeNull();
    expect(scene.children).toContain(viewer.selectionHelper);

    bindSelectionBox(viewer, null);
    expect(viewer.selectedNode).toBeNull();
    expect(viewer.selectionHelper).toBeNull();
    expect(scene.children).toHaveLength(0);
  });

  it("resetLoadedScene hides every selection helper and clears the selection nodes", () => {
    const group = new THREE.Group();
    const scene = new THREE.Scene();
    scene.add(group);
    const nodeA = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    const nodeB = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    const h1 = new THREE.Box3Helper(new THREE.Box3().setFromObject(nodeA), new THREE.Color(0xffaa00));
    const h2 = new THREE.Box3Helper(new THREE.Box3().setFromObject(nodeB), new THREE.Color(0xffaa00));
    scene.add(h1);
    scene.add(h2);
    const kit = {
      loadedGroup: group,
      scene,
      selectedNode: nodeA,
      selectionHelper: h1,
      selectionNodes: [nodeA, nodeB],
      selectionHelpers: [h1, h2],
    } as unknown as RendererKit;

    resetLoadedScene(kit);

    expect(kit.selectedNode).toBeNull();
    expect(h1.visible).toBe(false);
    expect(h2.visible).toBe(false);
    expect(kit.selectionNodes ?? []).toHaveLength(0);
    expect(kit.selectionHelper).toBe(h1);
  });
});

describe("refreshSceneAfterEdit selection orbit pivot preservation", () => {
  it("moves the orbit pivot to the restored view target after a full rebuild with an active selection", async () => {
    const prevSelectedPath = stageState.selectedPath;
    const prevSelectedPaths = stageState.selectedPaths;
    stageState.selectedPath = "/Scene/Shape";
    const kit = integrateKit();
    const targetsAtReset: number[][] = [];
    const resetPivot = vi.fn(() => {
      targetsAtReset.push(kit.controls.target.toArray());
    });
    kit.resetOrbitPivotToTarget = resetPivot;
    const oldGroup = new THREE.Group();
    kit.loadedGroup = oldGroup;
    kit.scene!.add(oldGroup);
    kit.camera.position.set(3, 4, 5);
    kit.controls.target.set(1, 2, 3);
    kit.camera.fov = 50;
    const refreshSpy = vi.spyOn(renderState, "refreshAfterEdit").mockResolvedValue(true);
    const loadSpy = vi
      .spyOn(renderState, "loadRenderScene")
      .mockResolvedValue(namedGroup("/Scene/Shape").group);

    try {
      const rebuilt = await refreshSceneAfterEdit(kit, ["/"]);

      expect(rebuilt).toBe(true);
      expect(targetsAtReset.length).toBeGreaterThanOrEqual(1);
      expect(targetsAtReset[targetsAtReset.length - 1]).toEqual([1, 2, 3]);
      expect(kit.controls.target.toArray()).toEqual([1, 2, 3]);
    } finally {
      stageState.selectedPath = prevSelectedPath;
      stageState.selectedPaths = prevSelectedPaths;
      refreshSpy.mockRestore();
      loadSpy.mockRestore();
    }
  });
});
