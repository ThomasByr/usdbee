// Frame-loop pin: the selection box follows the selected node every frame,
// playback included (the orange box and the gizmo anchor both read it), and
// a pose's invalidated geometry bounding box costs at most one vertex walk.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(() => Promise.resolve()) }));

import * as THREE from "three";
import { RendererKit } from "./RendererKit.svelte";
import * as frameDiag from "#lib/perf/frameDiag.js";
import { viewerSettings } from "#lib/state/viewerSettings.svelte.js";
import { controlsState } from "#lib/state/controlsState.svelte.js";
import { consumeShadowUpdate, requestShadowUpdate } from "./shadowMapUpdate";

function makeKit(playing: boolean, controlsChanged = false) {
  const kit = new RendererKit();
  const node = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
  kit.scene = new THREE.Scene();
  kit.camera = new THREE.PerspectiveCamera();
  // `shadowDraws` records what the shadow pass saw at each render: three.js
  // clears needsUpdate itself once it has drawn the map.
  const shadowDraws: boolean[] = [];
  // three.js's own default: production code must turn it off, and the test
  // proves it did.
  const shadowMap = { autoUpdate: true, needsUpdate: false };
  kit.renderer = {
    render: vi.fn(() => {
      shadowDraws.push(shadowMap.needsUpdate);
      shadowMap.needsUpdate = false;
    }),
    setSize: vi.fn(),
    shadowMap,
  } as unknown as THREE.WebGLRenderer;
  kit.controls = { update: vi.fn(() => controlsChanged) } as unknown as RendererKit["controls"];
  kit.selectedNode = node;
  kit.selectionHelper = new THREE.Box3Helper(new THREE.Box3(), new THREE.Color(0xffffff));
  kit.isPlayingAnim = playing;
  return { kit, node, shadowDraws };
}

// The loop samples performance.now() itself, so the test drives that clock and
// passes an independent rAF timestamp, as the webview does.
let clockMs = 0;

function frame(kit: RendererKit, stepMs = 20, rafJitterMs = 0) {
  clockMs += stepMs;
  (kit as any).animate(clockMs + rafJitterMs);
}

function boxOf(kit: RendererKit): THREE.Box3 {
  return kit.selectionHelper!.box;
}

beforeEach(() => {
  // No recursive rAF ticks: the test drives every frame itself.
  vi.stubGlobal("requestAnimationFrame", () => 0);
  clockMs = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => clockMs);
  consumeShadowUpdate();
});

afterEach(() => {
  viewerSettings.maxFps = 60;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("fps limiter", () => {
  it("gates on the sampled clock, not on the raf timestamp", () => {
    // The webview's rAF argument is its own clock, so it can wobble around the
    // time the callback actually ran; the gate must not read it.
    const { kit, shadowDraws } = makeKit(true, true);
    for (let i = 0; i < 6; i++) frame(kit, 20, i % 2 === 0 ? -9 : 9);
    expect(shadowDraws).toHaveLength(6);
  });

  it("stamps the render ring with the clock the gate decided on", () => {
    // The gate no longer trusts the rAF stamp, so the render ring must not
    // either: renderFps is the number the whole round is judged by.
    const { kit } = makeKit(true, true);
    for (let i = 0; i < 4; i++) frame(kit, 20, i % 2 === 0 ? -9 : 9);
    const diag = frameDiag.snapshot();
    expect(diag.renderP50).toBeCloseTo(20, 5);
    expect(diag.renderFps).toBeCloseTo(50, 5);
  });

  it("renders every dirty callback when uncapped", () => {
    // Uncapped removes only the fps gate: clean frames still skip, so the
    // camera change (controlsChanged) keeps every callback dirty.
    const { kit, shadowDraws } = makeKit(true, true);
    viewerSettings.maxFps = 0;
    for (let i = 0; i < 5; i++) frame(kit, 3);
    expect(shadowDraws).toHaveLength(5);
  });

  it("renders the first frame on a clock that has not ticked yet", () => {
    // init calls animate() synchronously, so the first decision sees a clock
    // near zero and no anchor: pacing it against 0 drops the first frame.
    const { kit, shadowDraws } = makeKit(true, true);
    clockMs = 2;
    frame(kit, 0);
    expect(shadowDraws).toHaveLength(1);
  });

  it("drops the export frames' records while the loop is parked", () => {
    // An export poses once per frame through setStageTime, so its records
    // would fill the 10 s rings and pollute the snapshot the user reads next.
    const { kit, shadowDraws } = makeKit(true);
    kit.showExportModal = true;
    frameDiag.reset();
    frameDiag.onPoseApplied(40);
    frame(kit);
    frame(kit);

    expect(shadowDraws).toHaveLength(0);
    expect(frameDiag.snapshot().applyN).toBe(0);
  });

  it("leaves the skipped time to the next rendered frame", () => {
    const { kit, shadowDraws } = makeKit(true, true);
    const deltas: number[] = [];
    frameDiag.reset();
    kit.onAdvanceTime = (delta) => deltas.push(delta);
    frame(kit); // starts the playback clock
    frame(kit);
    frame(kit, 8); // under the max-fps interval: skipped
    frame(kit, 12); // renders and pays the skipped 8 ms too

    expect(shadowDraws).toHaveLength(3);
    expect(frameDiag.snapshot().throttled).toBe(1);
    expect(deltas).toHaveLength(3);
    expect(deltas[2]).toBeCloseTo(0.02, 4);
  });
});

describe("selection box during playback", () => {
  it("follows the pose every frame while playback runs", () => {
    const { kit, node } = makeKit(true);
    frame(kit);
    const setFromObject = vi.spyOn(THREE.Box3.prototype, "setFromObject");
    setFromObject.mockClear();

    node.position.set(5, 0, 0);
    node.updateMatrixWorld(true);
    frame(kit);

    expect(setFromObject).toHaveBeenCalledTimes(1);
    expect(boxOf(kit).min.x).toBeCloseTo(4.5, 6);

    node.position.set(-2, 0, 0);
    node.updateMatrixWorld(true);
    frame(kit);

    expect(setFromObject).toHaveBeenCalledTimes(2);
    expect(boxOf(kit).min.x).toBeCloseTo(-2.5, 6);
  });

  it("rescans on the paused frame and tracks pose changes while paused", () => {
    const { kit, node } = makeKit(false);
    const setFromObject = vi.spyOn(THREE.Box3.prototype, "setFromObject");
    frame(kit);
    expect(setFromObject).toHaveBeenCalledTimes(1);

    // Paused scrub: the node re-poses, the box follows it.
    node.position.set(-3, 0, 0);
    node.updateMatrixWorld(true);
    setFromObject.mockClear();
    frame(kit);

    expect(setFromObject).toHaveBeenCalledTimes(1);
    expect(boxOf(kit).min.x).toBeCloseTo(-3.5, 6);
  });

  it("starts a fresh pose chain on the frame where playback resumes", () => {
    const { kit } = makeKit(true);
    const table = vi.spyOn(console, "table").mockImplementation(() => {});
    frameDiag.reset();
    frameDiag.onPose(0, 0);

    kit.isPlayingAnim = false;
    frame(kit); // play -> pause: the dump, not a chain reset
    kit.isPlayingAnim = true;
    frame(kit); // pause -> play: the resume must not inherit the pause

    frameDiag.onPose(3000, 1); // first present after a 3 s pause
    frameDiag.onPose(3041.7, 2);

    const diag = frameDiag.snapshot();
    expect(diag.poseN).toBe(1);
    expect(diag.poseMax).toBe(41.7);
    table.mockRestore();
  });

  it("tracks a selection change during playback", () => {
    const { kit } = makeKit(true);
    frame(kit);

    const other = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    other.position.set(10, 0, 0);
    kit.selectedNode = other;
    // A previously hidden box must come back with the new selection.
    kit.selectionHelper!.visible = false;
    frame(kit);

    expect(boxOf(kit).min.x).toBeCloseTo(9, 6);
    expect(kit.selectionHelper!.visible).toBe(true);
  });

  it("hides the box when the selection clears during playback", () => {
    const { kit } = makeKit(true);
    frame(kit);
    expect(kit.selectionHelper!.visible).toBe(true);

    kit.selectedNode = null;
    frame(kit);

    expect(kit.selectionHelper!.visible).toBe(false);
  });
});

describe("resize observer", () => {
  it("ignores viewport resizes while the export modal is open", () => {
    const { kit } = makeKit(true);
    kit.camera = new THREE.PerspectiveCamera();
    kit.canvas = {
      parentElement: { clientWidth: 800, clientHeight: 600 },
    } as unknown as HTMLCanvasElement;
    const setSize = kit.renderer.setSize as unknown as ReturnType<typeof vi.fn>;
    const resize = (kit as unknown as { onResize: () => void }).onResize;

    kit.showExportModal = true;
    resize();
    expect(setSize).not.toHaveBeenCalled();

    kit.showExportModal = false;
    resize();
    expect(setSize).toHaveBeenCalledWith(800, 600, false);
  });
});

describe("unchanged frames", () => {
  it("skips renderer.render when nothing is dirty, still updates controls", () => {
    const { kit } = makeKit(false);
    frame(kit); // first frame: the render camera is adopted
    (kit.renderer.render as unknown as ReturnType<typeof vi.fn>).mockClear();

    frame(kit);

    expect(kit.renderer.render).not.toHaveBeenCalled();
    expect(kit.controls.update).toHaveBeenCalledTimes(2);
  });

  it("renders when the shadow dirty flag is requested", () => {
    const { kit } = makeKit(false);
    requestShadowUpdate();

    frame(kit);

    expect(kit.renderer.render).toHaveBeenCalledTimes(1);
  });

  it("renders when OrbitControls reports a change", () => {
    const { kit } = makeKit(false);
    kit.controls = { update: vi.fn(() => true) } as unknown as RendererKit["controls"];

    frame(kit);

    expect(kit.renderer.render).toHaveBeenCalledTimes(1);
  });

  it("renders when a pointer drag moved the camera before the loop's update", () => {
    // OrbitControls consumes the drag delta in its pointermove handler, so
    // its next update() in the loop reports no change while the pose moved.
    const { kit } = makeKit(false);
    frame(kit); // first frame: adopts the camera pose
    (kit.renderer.render as unknown as ReturnType<typeof vi.fn>).mockClear();

    kit.camera.rotateY(0.01);
    kit.controls = { update: vi.fn(() => false) } as unknown as RendererKit["controls"];
    frame(kit);

    expect(kit.renderer.render).toHaveBeenCalledTimes(1);
  });
});

describe("shadow map updates", () => {
  it("draws the map on the first frame, then leaves it alone on plain frames", () => {
    const { kit, shadowDraws } = makeKit(false);
    requestShadowUpdate();

    frame(kit);
    frame(kit);
    frame(kit);

    // The clean frames are skipped whole, not drawn with a stale map.
    expect(shadowDraws).toEqual([true]);
  });

  it("does not redraw while a paused scene is orbited", () => {
    const { kit, shadowDraws } = makeKit(true);
    kit.isPlayingAnim = false;
    kit.camera = new THREE.PerspectiveCamera();
    // OrbitControls motion moves the camera only: no caster moves.
    kit.controls = {
      update: vi.fn(() => kit.camera.position.set(kit.camera.position.x + 1, 0, 3)),
    } as unknown as RendererKit["controls"];
    requestShadowUpdate();

    frame(kit);
    frame(kit);
    frame(kit);

    expect(shadowDraws).toEqual([true, false, false]);
  });

  it("redraws the frame after a request, once", () => {
    const { kit, shadowDraws } = makeKit(true);
    requestShadowUpdate();
    frame(kit);

    requestShadowUpdate(); // a pose, an edit refresh or a load landed
    frame(kit);
    frame(kit);

    expect(shadowDraws).toEqual([true, true]);
  });
});

describe("reset camera view", () => {
  it("drops the bridge pin, so a rebuild cannot put it back", () => {
    const kit = new RendererKit();
    kit.camera = new THREE.PerspectiveCamera(50, 1);
    kit.controls = {
      target: new THREE.Vector3(),
      reset: vi.fn(),
      update: vi.fn(),
      saveState: vi.fn(),
    } as unknown as RendererKit["controls"];
    kit.sceneSize = 10;
    vi.stubGlobal("localStorage", { setItem: vi.fn() });
    kit.pinnedCamera = {
      position: new THREE.Vector3(5, 6, 7),
      target: new THREE.Vector3(1, 2, 3),
    };

    kit.resetCameraView();

    expect(kit.pinnedCamera).toBeNull();
    expect(kit.controls.reset).toHaveBeenCalled();
    expect(kit.fov).toBe(75);
  });

  it("resets the saved orbit center to the reset controls target", () => {
    const kit = new RendererKit();
    kit.camera = new THREE.PerspectiveCamera(50, 1);
    kit.camera.position.set(0, 0, 20);
    const target = new THREE.Vector3(9, 9, 9);
    kit.controls = {
      target,
      reset: vi.fn(() => {
        target.set(0, 0, 0);
        kit.camera.position.set(0, 0, 30);
      }),
      update: vi.fn(),
      saveState: vi.fn(),
    } as unknown as RendererKit["controls"];
    kit.sceneSize = 10;
    vi.stubGlobal("localStorage", { setItem: vi.fn() });
    kit.orbitPivotCenter.set(50, 60, 70);

    kit.resetCameraView();

    expect(kit.orbitPivotCenter.toArray()).toEqual([0, 0, 0]);
    expect(kit.camera.position.distanceTo(kit.orbitPivotCenter)).toBe(30);
  });
});

describe("active gpu name", () => {
  it("reads the friendly name from the debug renderer info", () => {
    const { kit } = makeKit(false);
    const raw =
      "ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Laptop GPU (0x000028E0) Direct3D11 vs_5_0 ps_5_0, D3D11)";
    const gl = {
      getExtension: vi.fn(() => ({ UNMASKED_RENDERER_WEBGL: 0x9246 })),
      getParameter: vi.fn(() => raw),
    };
    kit.renderer = {
      ...(kit.renderer as unknown as Record<string, unknown>),
      getContext: () => gl,
    } as unknown as THREE.WebGLRenderer;

    expect(kit.activeGpuName()).toBe("NVIDIA GeForce RTX 4060 Laptop GPU");
  });

  it("returns Unknown when no renderer exists", () => {
    expect(new RendererKit().activeGpuName()).toBe("Unknown");
  });
});

describe("frame diagnostics logging", () => {
  it("prints no frame table when playback stops in a production build", () => {
    vi.stubEnv("DEV", false);
    const tableSpy = vi.spyOn(console, "table").mockImplementation(() => {});
    try {
      const { kit } = makeKit(true);
      frame(kit);
      kit.isPlayingAnim = false;
      frame(kit);
      expect(tableSpy).not.toHaveBeenCalled();
    } finally {
      tableSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("prints the frame table when playback stops in development", () => {
    const tableSpy = vi.spyOn(console, "table").mockImplementation(() => {});
    try {
      const { kit } = makeKit(true);
      frame(kit);
      kit.isPlayingAnim = false;
      frame(kit);
      expect(tableSpy).toHaveBeenCalledTimes(1);
    } finally {
      tableSpy.mockRestore();
    }
  });
});

describe("fixed center orbit", () => {
  function makePivotKit() {
    const kit = new RendererKit();
    kit.scene = new THREE.Scene();
    kit.camera = new THREE.PerspectiveCamera();
    kit.camera.position.set(0, 0, 20);
    kit.camera.lookAt(0, 0, 0);
    kit.camera.updateMatrixWorld();
    const shadowMap = { autoUpdate: true, needsUpdate: false };
    kit.renderer = {
      render: vi.fn(() => {
        shadowMap.needsUpdate = false;
      }),
      setSize: vi.fn(),
      shadowMap,
    } as unknown as THREE.WebGLRenderer;
    const target = new THREE.Vector3();
    kit.controls = {
      target,
      mouseButtons: {
        LEFT: THREE.MOUSE.ROTATE,
        MIDDLE: THREE.MOUSE.DOLLY,
        RIGHT: THREE.MOUSE.PAN,
      },
      update: vi.fn(() => false),
      enabled: true,
    } as unknown as RendererKit["controls"];
    kit.selectedNode = null;
    kit.selectionHelper = null;
    kit.isPlayingAnim = false;
    return { kit, target };
  }

  it("latches the saved center without moving or turning the camera", () => {
    const { kit, target } = makePivotKit();
    const beforePos = kit.camera.position.toArray();
    const beforeQuat = kit.camera.quaternion.toArray();

    kit.setOrbitPivotCenter(new THREE.Vector3(5, 3, -2));

    expect(kit.orbitPivotCenter.toArray()).toEqual([5, 3, -2]);
    expect(kit.camera.position.toArray()).toEqual(beforePos);
    expect(kit.camera.quaternion.toArray()).toEqual(beforeQuat);
    expect(target.toArray()).toEqual([0, 0, 0]);
  });

  it("orbits around the saved center at fixed radius and keeps controls.update() from snapping", async () => {
    const { OrbitControls } = await import("three/addons/controls/OrbitControls.js");
    const { kit } = makePivotKit();
    const fakeDoc = { addEventListener: () => {}, removeEventListener: () => {} };
    const fakeEl = {
      clientHeight: 800,
      clientWidth: 1200,
      style: {} as Record<string, string>,
      addEventListener: () => {},
      removeEventListener: () => {},
      setPointerCapture: () => {},
      releasePointerCapture: () => {},
      getRootNode: () => fakeDoc,
      ownerDocument: fakeDoc,
    } as unknown as HTMLElement;
    const oc = new OrbitControls(kit.camera, fakeEl);
    oc.enableDamping = false;
    oc.enableRotate = false;
    oc.target.set(0, 0, 0);
    kit.camera.position.set(0, 0, 20);
    kit.camera.lookAt(0, 0, 0);
    oc.update();
    // Turn the camera off the pivot ray so a stale controls.target would snap it back.
    kit.camera.quaternion.premultiply(
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), THREE.MathUtils.degToRad(35)),
    );
    kit.camera.updateMatrixWorld();
    kit.controls = oc;
    kit.setOrbitPivotCenter(new THREE.Vector3(0, 0, 0));
    kit.pinnedCamera = {
      position: new THREE.Vector3(1, 1, 1),
      target: new THREE.Vector3(0, 0, 0),
    };

    kit.orbitByPixels(120, 45, 800);

    const pos = kit.camera.position.clone();
    const quat = kit.camera.quaternion.clone();
    const radius = kit.camera.position.distanceTo(kit.orbitPivotCenter);
    expect(radius).toBeCloseTo(20, 9);
    expect(kit.pinnedCamera).toBeNull();
    const forward = kit.camera.getWorldDirection(new THREE.Vector3());
    const toTarget = oc.target.clone().sub(kit.camera.position).normalize();
    expect(forward.dot(toTarget)).toBeCloseTo(1, 9);

    oc.update();

    expect(kit.camera.position.distanceTo(pos)).toBeLessThan(1e-6);
    expect(kit.camera.quaternion.angleTo(quat)).toBeLessThan(1e-6);
    expect(kit.camera.position.distanceTo(kit.orbitPivotCenter)).toBeCloseTo(radius, 9);
    oc.dispose();
  });

  it("refuses to orbit while controls are disabled, a USD camera is active, or orbit is blocked", () => {
    const { kit } = makePivotKit();
    kit.setOrbitPivotCenter(new THREE.Vector3(0, 0, 0));
    const before = kit.camera.position.toArray();

    kit.controls.enabled = false;
    kit.orbitByPixels(40, 20, 800);
    expect(kit.camera.position.toArray()).toEqual(before);

    kit.controls.enabled = true;
    kit.activeCameraIndex = 0;
    kit.orbitByPixels(40, 20, 800);
    expect(kit.camera.position.toArray()).toEqual(before);

    kit.activeCameraIndex = -1;
    kit.orbitBlockedProvider = () => true;
    kit.orbitByPixels(40, 20, 800);
    expect(kit.camera.position.toArray()).toEqual(before);
  });

  it("keeps the saved center and camera untouched across deselect and animation frames", () => {
    const { kit } = makePivotKit();
    kit.setOrbitPivotCenter(new THREE.Vector3(4, 5, 6));
    const pos = kit.camera.position.toArray();

    frame(kit);
    frame(kit);
    frame(kit);

    expect(kit.orbitPivotCenter.toArray()).toEqual([4, 5, 6]);
    expect(kit.camera.position.toArray()).toEqual(pos);
  });

  it("translates the saved center with the camera on WASD keys at unchanged radius", () => {
    const { kit } = makePivotKit();
    kit.setOrbitPivotCenter(new THREE.Vector3(0, 0, 5));
    const camBefore = kit.camera.position.clone();
    const pivotBefore = kit.orbitPivotCenter.clone();
    const radiusBefore = camBefore.distanceTo(pivotBefore);

    kit.keysPressed.add(controlsState.keybindings.forward);
    frame(kit);
    frame(kit);
    kit.keysPressed.clear();

    const camDelta = kit.camera.position.clone().sub(camBefore);
    const pivotDelta = kit.orbitPivotCenter.clone().sub(pivotBefore);
    expect(camDelta.length()).toBeGreaterThan(0);
    expect(pivotDelta.x).toBeCloseTo(camDelta.x, 6);
    expect(pivotDelta.y).toBeCloseTo(camDelta.y, 6);
    expect(pivotDelta.z).toBeCloseTo(camDelta.z, 6);
    expect(kit.camera.position.distanceTo(kit.orbitPivotCenter)).toBeCloseTo(radiusBefore, 6);
  });

  it("turns the camera in place with turn keys and keeps the saved center on the view ray", () => {
    const { kit } = makePivotKit();
    kit.setOrbitPivotCenter(new THREE.Vector3(0, 0, 0));
    const startPos = kit.camera.position.clone();

    kit.keysPressed.add(controlsState.keybindings.turnLeft);
    frame(kit);
    frame(kit);
    kit.keysPressed.clear();

    expect(kit.camera.position.distanceTo(startPos)).toBeCloseTo(0, 10);
    expect(kit.camera.position.distanceTo(kit.orbitPivotCenter)).toBeCloseTo(20, 8);
    expect(kit.orbitPivotCenter.x).toBeLessThan(0);
    const forward = new THREE.Vector3();
    kit.camera.getWorldDirection(forward);
    const toPivot = kit.orbitPivotCenter.clone().sub(kit.camera.position).normalize();
    expect(forward.dot(toPivot)).toBeCloseTo(1, 7);

    const { kit: rightKit } = makePivotKit();
    rightKit.setOrbitPivotCenter(new THREE.Vector3(0, 0, 0));
    rightKit.keysPressed.add(controlsState.keybindings.turnRight);
    frame(rightKit);
    rightKit.keysPressed.clear();
    expect(rightKit.orbitPivotCenter.x).toBeGreaterThan(0);
    expect(rightKit.camera.position.distanceTo(rightKit.orbitPivotCenter)).toBeCloseTo(20, 8);
  });

  it("clears the orbit drag latch when controls are disabled or orbit is blocked", () => {
    const { kit } = makePivotKit();
    kit.orbitDragging = true;
    kit.controls.enabled = false;
    frame(kit);
    expect(kit.orbitDragging).toBe(false);

    kit.controls.enabled = true;
    kit.orbitDragging = true;
    kit.orbitBlockedProvider = () => true;
    frame(kit);
    expect(kit.orbitDragging).toBe(false);
  });

  it("carries orbit momentum into inertial frames only while damping is enabled", () => {
    const { kit } = makePivotKit();
    kit.setOrbitPivotCenter(new THREE.Vector3(0, 0, 0));
    kit.enableDamping = true;
    // Flick speed in pixels per millisecond, as a drag would leave it.
    (kit as unknown as { orbitInertiaX: number }).orbitInertiaX = 1;

    const start = kit.camera.position.clone();
    frame(kit);
    const afterFirst = kit.camera.position.clone();
    expect(afterFirst.distanceTo(start)).toBeGreaterThan(0);

    kit.enableDamping = false;
    frame(kit);
    expect(kit.camera.position.distanceTo(afterFirst)).toBeCloseTo(0, 9);

    kit.enableDamping = true;
    frame(kit);
    expect(kit.camera.position.distanceTo(afterFirst)).toBeCloseTo(0, 9);
  });

  it("starts the coast at the pointer speed, whatever the pointer event rate", () => {
    const { kit } = makePivotKit();
    const pivot = new THREE.Vector3(0, 0, 0);
    kit.setOrbitPivotCenter(pivot);
    kit.enableDamping = true;
    frame(kit); // Prime the frame clock so the coast frame sees a 16 ms delta.
    const internals = kit as unknown as {
      orbitLastMoveAt: number;
      trackOrbitSpeed: (dx: number, dy: number) => void;
    };

    // Drag at 1 px/ms: 8 ms pointer events, so 16 px per 16 ms frame.
    internals.orbitLastMoveAt = clockMs;
    for (let i = 0; i < 4; i++) {
      clockMs += 8;
      internals.trackOrbitSpeed(8, 0);
    }

    const pose = {
      position: kit.camera.position.clone(),
      quaternion: kit.camera.quaternion.clone(),
    };
    kit.orbitByPixels(16, 0);
    const dragFrameAngle = pose.position.angleTo(kit.camera.position);
    kit.camera.position.copy(pose.position);
    kit.camera.quaternion.copy(pose.quaternion);

    frame(kit, 16);
    const coastFrameAngle = pose.position.angleTo(kit.camera.position);

    expect(coastFrameAngle).toBeCloseTo(dragFrameAngle, 6);
  });

  it("cools the coast by the same wall-clock amount at any frame rate", () => {
    const speedAfter = (stepMs: number, elapsedMs: number) => {
      const { kit } = makePivotKit();
      // A tall viewport keeps the orbit angle small enough to measure directly.
      (kit.renderer as unknown as { domElement: { clientHeight: number } }).domElement = {
        clientHeight: 100_000,
      };
      kit.setOrbitPivotCenter(new THREE.Vector3(0, 0, 0));
      kit.enableDamping = true;
      frame(kit);
      (kit as unknown as { orbitInertiaX: number }).orbitInertiaX = 1; // px per ms

      for (let i = 0; i < Math.round(elapsedMs / stepMs); i++) frame(kit, stepMs);
      const before = kit.camera.position.clone();
      frame(kit, stepMs);
      return before.angleTo(kit.camera.position) / stepMs;
    };

    expect(speedAfter(32, 200)).toBeCloseTo(speedAfter(16, 200), 5);
  });

  it("drops the coast after a frame gap longer than the stale window", () => {
    const { kit } = makePivotKit();
    kit.setOrbitPivotCenter(new THREE.Vector3(0, 0, 0));
    kit.enableDamping = true;
    (kit as unknown as { orbitInertiaX: number }).orbitInertiaX = 1;
    frame(kit);
    const before = kit.camera.position.clone();

    frame(kit, 300);

    expect(kit.camera.position.distanceTo(before)).toBeCloseTo(0, 9);
    expect((kit as unknown as { orbitInertiaX: number }).orbitInertiaX).toBe(0);
  });

  it("drops momentum and the velocity seed when a pointer event gap exceeds the speed window", () => {
    const { kit } = makePivotKit();
    kit.setOrbitPivotCenter(new THREE.Vector3(0, 0, 0));
    kit.enableDamping = true;
    const internals = kit as unknown as {
      orbitLastMoveAt: number;
      orbitInertiaX: number;
      trackOrbitSpeed: (dx: number, dy: number) => void;
    };

    internals.orbitLastMoveAt = clockMs;
    clockMs += 8;
    internals.trackOrbitSpeed(8, 0);
    clockMs += 8;
    internals.trackOrbitSpeed(8, 0);
    expect(internals.orbitInertiaX).toBeGreaterThan(0);

    clockMs += 60;
    internals.trackOrbitSpeed(60, 0);
    expect(internals.orbitInertiaX).toBe(0);

    clockMs += 8;
    internals.trackOrbitSpeed(8, 0);
    expect(internals.orbitInertiaX).toBeCloseTo(1, 6);
  });

  it("drops orbit inertia while frames are parked for the export modal", () => {
    const { kit } = makePivotKit();
    kit.setOrbitPivotCenter(new THREE.Vector3(0, 0, 0));
    kit.enableDamping = true;
    (kit as unknown as { orbitInertiaX: number }).orbitInertiaX = 1;
    kit.showExportModal = true;
    frame(kit);
    expect((kit as unknown as { orbitInertiaX: number }).orbitInertiaX).toBe(0);

    kit.showExportModal = false;
    const before = kit.camera.position.clone();
    frame(kit);
    expect(kit.camera.position.distanceTo(before)).toBeCloseTo(0, 9);
  });
});

describe("multi selection box frame updates", () => {
  type SelectionArrays = {
    selectionHelpers: THREE.Box3Helper[];
    selectionNodes: THREE.Object3D[];
  };

  function assignSelectionArrays(
    kit: RendererKit,
    helpers: THREE.Box3Helper[],
    nodes: THREE.Object3D[],
  ): void {
    const target = kit as unknown as Partial<SelectionArrays>;
    target.selectionHelpers = helpers;
    target.selectionNodes = nodes;
  }

  function multiKit() {
    const { kit } = makeKit(true);
    const n1 = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    const n2 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    n2.position.set(10, 0, 0);
    const h1 = new THREE.Box3Helper(new THREE.Box3(), new THREE.Color(0xffaa00));
    const h2 = new THREE.Box3Helper(new THREE.Box3(), new THREE.Color(0xffaa00));
    kit.scene.add(h1);
    kit.scene.add(h2);
    kit.selectedNode = n1;
    kit.selectionHelper = h1;
    assignSelectionArrays(kit, [h1, h2], [n1, n2]);
    return { kit, n1, n2, h1, h2 };
  }

  function centerX(helper: THREE.Box3Helper): number {
    const center = new THREE.Vector3();
    helper.box.getCenter(center);
    return center.x;
  }

  it("refreshes every selection pair to its own node", () => {
    const { kit, n1, n2, h1, h2 } = multiKit();
    n1.position.set(3, 0, 0);
    n2.position.set(20, 0, 0);
    n1.updateMatrixWorld(true);
    n2.updateMatrixWorld(true);

    kit.refreshSelectionBox();

    expect(centerX(h1)).toBeCloseTo(3, 6);
    expect(centerX(h2)).toBeCloseTo(20, 6);
    expect(h1.visible).toBe(true);
    expect(h2.visible).toBe(true);
  });

  it("toggles visibility per helper and requests a shadow update only on change", () => {
    const { kit, n1, h1, h2 } = multiKit();
    const empty = new THREE.Group();
    assignSelectionArrays(kit, [h1, h2], [n1, empty]);
    consumeShadowUpdate();

    kit.refreshSelectionBox();

    expect(h1.visible).toBe(true);
    expect(h2.visible).toBe(false);
    expect(consumeShadowUpdate()).toBe(true);

    kit.refreshSelectionBox();
    expect(h2.visible).toBe(false);
    expect(consumeShadowUpdate()).toBe(false);
  });

  it("updates all multi boxes from the frame loop", () => {
    const { kit, n1, n2, h1, h2 } = multiKit();
    n1.position.set(3, 0, 0);
    n2.position.set(20, 0, 0);
    n1.updateMatrixWorld(true);
    n2.updateMatrixWorld(true);

    frame(kit);

    expect(centerX(h1)).toBeCloseTo(3, 6);
    expect(centerX(h2)).toBeCloseTo(20, 6);
  });

  it("hides every helper when the selection clears", () => {
    const { kit, h1, h2 } = multiKit();
    frame(kit);
    expect(h1.visible).toBe(true);
    expect(h2.visible).toBe(true);

    kit.selectedNode = null;
    assignSelectionArrays(kit, [h1, h2], []);
    frame(kit);

    expect(h1.visible).toBe(false);
    expect(h2.visible).toBe(false);
  });

  it("(control) legacy single-field selection still refreshes", () => {
    const { kit } = makeKit(false);
    const node = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    node.position.set(4, 0, 0);
    node.updateMatrixWorld(true);
    const helper = new THREE.Box3Helper(new THREE.Box3(), new THREE.Color(0xffaa00));
    assignSelectionArrays(kit, [], []);
    kit.selectedNode = node;
    kit.selectionHelper = helper;

    kit.refreshSelectionBox();

    expect(centerX(helper)).toBeCloseTo(4, 6);
    expect(helper.visible).toBe(true);
  });
});

describe("focusCameraOnPoint turn-in-place", () => {
  function makeFocusKit() {
    const kit = new RendererKit();
    kit.scene = new THREE.Scene();
    kit.camera = new THREE.PerspectiveCamera(75, 1, 0.1, 100);
    kit.camera.position.set(0, 0, 10);
    kit.camera.lookAt(0, 0, 0);
    kit.camera.updateMatrixWorld();
    const shadowMap = { autoUpdate: true, needsUpdate: false };
    kit.renderer = {
      render: vi.fn(() => {
        shadowMap.needsUpdate = false;
      }),
      setSize: vi.fn(),
      shadowMap,
    } as unknown as THREE.WebGLRenderer;
    kit.controls = {
      target: new THREE.Vector3(),
      update: vi.fn(() => false),
      enabled: true,
      mouseButtons: {
        LEFT: THREE.MOUSE.ROTATE,
        MIDDLE: THREE.MOUSE.DOLLY,
        RIGHT: THREE.MOUSE.PAN,
      },
    } as unknown as RendererKit["controls"];
    kit.selectedNode = null;
    kit.selectionHelper = null;
    kit.isPlayingAnim = false;
    const api = kit as any;
    return { kit, api };
  }

  function angleToTarget(kit: RendererKit, target: THREE.Vector3): number {
    const dir = kit.camera.getWorldDirection(new THREE.Vector3());
    return dir.angleTo(target.clone().sub(kit.camera.position).normalize());
  }

  it("focusCameraOnPoint aims camera at target while keeping camera position unchanged", () => {
    const { kit, api } = makeFocusKit();
    const t0 = performance.now();
    const target = new THREE.Vector3(6, 3, -4);
    const beforePos = kit.camera.position.clone();
    expect(api.focusCameraOnPoint(target, 300)).toBe(true);
    expect(api.isFocusingCamera).toBe(true);
    expect(api.advanceCameraFocus(t0 + 300)).toBe(false);
    expect(api.isFocusingCamera).toBe(false);
    const dir = kit.camera.getWorldDirection(new THREE.Vector3());
    const expected = target.clone().sub(kit.camera.position).normalize();
    expect(dir.x).toBeCloseTo(expected.x, 6);
    expect(dir.y).toBeCloseTo(expected.y, 6);
    expect(dir.z).toBeCloseTo(expected.z, 6);
    expect(kit.camera.position.x).toBeCloseTo(beforePos.x, 9);
    expect(kit.camera.position.y).toBeCloseTo(beforePos.y, 9);
    expect(kit.camera.position.z).toBeCloseTo(beforePos.z, 9);
  });

  it("sets orbitPivotCenter to target and keeps controls.target on forward ray at constant radius every step", () => {
    const { kit, api } = makeFocusKit();
    const t0 = performance.now();
    const target = new THREE.Vector3(6, 3, -4);
    kit.orbitPivotCenter.set(0, 0, 0);
    kit.controls.target.set(0, 0, 0);
    const R = kit.camera.position.distanceTo(target);
    expect(api.focusCameraOnPoint(target, 300)).toBe(true);
    for (const dt of [0, 75, 150, 300]) {
      if (dt < 300) expect(api.advanceCameraFocus(t0 + dt)).toBe(true);
      else expect(api.advanceCameraFocus(t0 + dt)).toBe(false);
      expect(kit.orbitPivotCenter.x).toBeCloseTo(target.x, 9);
      expect(kit.orbitPivotCenter.y).toBeCloseTo(target.y, 9);
      expect(kit.orbitPivotCenter.z).toBeCloseTo(target.z, 9);
      expect(kit.controls.target.distanceTo(kit.camera.position)).toBeCloseTo(R, 5);
      const toTarget = kit.controls.target.clone().sub(kit.camera.position).normalize();
      const forward = kit.camera.getWorldDirection(new THREE.Vector3());
      expect(toTarget.dot(forward)).toBeCloseTo(1, 6);
    }
  });

  it("turns progressively through intermediate angles instead of snapping immediately", () => {
    const { kit, api } = makeFocusKit();
    const t0 = performance.now();
    const target = new THREE.Vector3(10, 0, 10);
    const angle0 = angleToTarget(kit, target);
    expect(angle0).toBeGreaterThan(0.5);
    expect(api.focusCameraOnPoint(target, 300)).toBe(true);
    expect(api.advanceCameraFocus(t0 + 50)).toBe(true);
    const angleNow = angleToTarget(kit, target);
    expect(angleNow).toBeGreaterThan(0.05);
    expect(angleNow).toBeLessThan(angle0 * 0.8);
    expect(api.advanceCameraFocus(t0 + 300)).toBe(false);
    expect(angleToTarget(kit, target)).toBeLessThan(1e-6);
  });

  it("integrates into animate loop frames", () => {
    const { kit, api } = makeFocusKit();
    viewerSettings.maxFps = 60;
    const target = new THREE.Vector3(10, 0, 10);
    const angle0 = angleToTarget(kit, target);
    expect(api.focusCameraOnPoint(target, 200)).toBe(true);
    frame(kit, 50);
    expect(api.isFocusingCamera).toBe(true);
    const midAngle = angleToTarget(kit, target);
    expect(midAngle).toBeLessThan(angle0);
    expect(midAngle).toBeGreaterThan(0);
    frame(kit, 200);
    expect(api.isFocusingCamera).toBe(false);
    expect(angleToTarget(kit, target)).toBeLessThan(1e-5);
  });

  it("clears tween state and advanceCameraFocus is a no-op once idle", () => {
    const { kit, api } = makeFocusKit();
    const t0 = performance.now();
    expect(api.focusCameraOnPoint(new THREE.Vector3(6, 3, -4), 300)).toBe(true);
    expect(api.advanceCameraFocus(t0 + 300)).toBe(false);
    expect(api.isFocusingCamera).toBe(false);
    const q = kit.camera.quaternion.clone();
    expect(api.advanceCameraFocus(t0 + 999)).toBe(false);
    expect(kit.camera.quaternion.x).toBeCloseTo(q.x, 10);
    expect(kit.camera.quaternion.y).toBeCloseTo(q.y, 10);
    expect(kit.camera.quaternion.z).toBeCloseTo(q.z, 10);
    expect(kit.camera.quaternion.w).toBeCloseTo(q.w, 10);
  });

  it("cancelCameraFocus aborts in-progress tween without applying final pose", () => {
    const { kit, api } = makeFocusKit();
    const t0 = performance.now();
    expect(api.focusCameraOnPoint(new THREE.Vector3(10, 0, 10), 300)).toBe(true);
    expect(api.advanceCameraFocus(t0 + 50)).toBe(true);
    const partial = kit.camera.quaternion.clone();
    api.cancelCameraFocus();
    expect(api.isFocusingCamera).toBe(false);
    expect(api.advanceCameraFocus(t0 + 300)).toBe(false);
    expect(kit.camera.quaternion.x).toBeCloseTo(partial.x, 10);
    expect(kit.camera.quaternion.y).toBeCloseTo(partial.y, 10);
    expect(kit.camera.quaternion.z).toBeCloseTo(partial.z, 10);
    expect(kit.camera.quaternion.w).toBeCloseTo(partial.w, 10);
  });

  it("cancels active focus tween when navigation keys are held (ignores unrelated keys)", () => {
    const { kit, api } = makeFocusKit();
    const t0 = performance.now();
    try {
      expect(api.focusCameraOnPoint(new THREE.Vector3(10, 0, 10), 300)).toBe(true);
      kit.keysPressed.add("k");
      expect(api.advanceCameraFocus(t0 + 50)).toBe(true);
      expect(api.isFocusingCamera).toBe(true);
      const partial = kit.camera.quaternion.clone();
      kit.keysPressed.add(controlsState.keybindings.forward);
      expect(api.advanceCameraFocus(t0 + 100)).toBe(false);
      expect(api.isFocusingCamera).toBe(false);
      expect(kit.camera.quaternion.x).toBeCloseTo(partial.x, 10);
      expect(kit.camera.quaternion.y).toBeCloseTo(partial.y, 10);
      expect(kit.camera.quaternion.z).toBeCloseTo(partial.z, 10);
      expect(kit.camera.quaternion.w).toBeCloseTo(partial.w, 10);
    } finally {
      kit.keysPressed.clear();
    }
  });

  it("cancels active focus tween on orbitByPixels and resetOrbitPivotToTarget", () => {
    const { kit, api } = makeFocusKit();
    expect(api.focusCameraOnPoint(new THREE.Vector3(6, 3, -4), 300)).toBe(true);
    kit.orbitByPixels(15, 0, 600);
    expect(api.isFocusingCamera).toBe(false);
    expect(api.focusCameraOnPoint(new THREE.Vector3(6, 3, -4), 300)).toBe(true);
    kit.resetOrbitPivotToTarget();
    expect(api.isFocusingCamera).toBe(false);
    expect(kit.orbitPivotCenter.x).toBeCloseTo(kit.controls.target.x, 9);
    expect(kit.orbitPivotCenter.y).toBeCloseTo(kit.controls.target.y, 9);
    expect(kit.orbitPivotCenter.z).toBeCloseTo(kit.controls.target.z, 9);
  });

  it("focusCameraOnPoint refuses invalid target or unavailable camera states without starting tween", () => {
    const { kit, api } = makeFocusKit();
    expect(api.focusCameraOnPoint(kit.camera.position.clone(), 300)).toBe(false);
    expect(api.isFocusingCamera).toBe(false);
    kit.activeCameraIndex = 0;
    try {
      expect(api.focusCameraOnPoint(new THREE.Vector3(6, 3, -4), 300)).toBe(false);
    } finally {
      kit.activeCameraIndex = -1;
    }
    kit.controls.enabled = false;
    try {
      expect(api.focusCameraOnPoint(new THREE.Vector3(6, 3, -4), 300)).toBe(false);
    } finally {
      kit.controls.enabled = true;
    }
    kit.orbitDragging = true;
    try {
      expect(api.focusCameraOnPoint(new THREE.Vector3(6, 3, -4), 300)).toBe(false);
    } finally {
      kit.orbitDragging = false;
    }
    expect(api.isFocusingCamera).toBe(false);
  });

  it("keeps camera position fixed during tween despite real OrbitControls damping residuals", async () => {
    const { OrbitControls } = await import("three/addons/controls/OrbitControls.js");
    const { kit, api } = makeFocusKit();
    const fakeDoc = { addEventListener: () => {}, removeEventListener: () => {} };
    const fakeEl = {
      clientHeight: 800,
      clientWidth: 1200,
      style: {} as Record<string, string>,
      addEventListener: () => {},
      removeEventListener: () => {},
      setPointerCapture: () => {},
      releasePointerCapture: () => {},
      getRootNode: () => fakeDoc,
      ownerDocument: fakeDoc,
    } as unknown as HTMLElement;
    const oc = new OrbitControls(kit.camera, fakeEl);
    oc.enableDamping = true;
    oc.dampingFactor = 0.05;
    oc.enableRotate = false;
    oc.autoRotate = false;
    kit.controls = oc as unknown as RendererKit["controls"];
    kit.camera.position.set(0, 0, 10);
    kit.camera.lookAt(0, 0, 0);
    oc.target.set(0, 0, 0);
    oc.update();
    const t0 = performance.now();
    const target = new THREE.Vector3(4, 2, -2);
    const posBefore = kit.camera.position.clone();
    const R = posBefore.distanceTo(target);
    try {
      (oc as any)._sphericalDelta.set(0.8, 0.4, 0);
      (oc as any)._panOffset.set(0.6, -0.3, 0.2);
      expect(api.focusCameraOnPoint(target, 300)).toBe(true);
      const steps = [0, 50, 100, 150, 200, 250, 300];
      for (let i = 0; i < steps.length; i++) {
        const t = t0 + steps[i];
        api.advanceCameraFocus(t);
        oc.update();
        expect(kit.camera.position.distanceTo(posBefore)).toBeLessThan(1e-6);
        expect(kit.controls.target.distanceTo(kit.camera.position)).toBeCloseTo(R, 5);
        const toTarget = kit.controls.target.clone().sub(kit.camera.position).normalize();
        const forward = kit.camera.getWorldDirection(new THREE.Vector3());
        expect(toTarget.dot(forward)).toBeCloseTo(1, 5);
      }
      for (const extra of [350, 400, 450, 500, 550, 600]) {
        api.advanceCameraFocus(t0 + extra);
        oc.update();
        expect(kit.camera.position.distanceTo(posBefore)).toBeLessThan(1e-6);
      }
      const finalDir = kit.camera.getWorldDirection(new THREE.Vector3());
      const expected = target.clone().sub(posBefore).normalize();
      expect(finalDir.x).toBeCloseTo(expected.x, 5);
      expect(finalDir.y).toBeCloseTo(expected.y, 5);
      expect(finalDir.z).toBeCloseTo(expected.z, 5);
    } finally {
      if (typeof (oc as any).dispose === "function") (oc as any).dispose();
    }
  });
});

describe("selection box pivot-lock color", () => {
  const setLock = (kit: RendererKit, v: boolean) => {
    (kit as any).setOrbitPivotOnGizmo(v);
  };
  const hexOf = (h: THREE.Box3Helper) => (h.material as THREE.LineBasicMaterial).color.getHex();

  function makePairHelpers(kit: RendererKit) {
    const n1 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    const n2 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    n2.position.set(3, 0, 0);
    n1.updateMatrixWorld(true);
    n2.updateMatrixWorld(true);
    const h1 = new THREE.Box3Helper(new THREE.Box3().setFromObject(n1), new THREE.Color(0xffaa00));
    const h2 = new THREE.Box3Helper(new THREE.Box3().setFromObject(n2), new THREE.Color(0xffaa00));
    kit.selectionNodes = [n1, n2];
    kit.selectionHelpers = [h1, h2];
    return { n1, n2, h1, h2 };
  }

  it("tints all selection helpers teal when locked and orange when unlocked", () => {
    const { kit } = makeKit(false);
    const { h1, h2 } = makePairHelpers(kit);
    try {
      frame(kit);
      expect(hexOf(h1)).toBe(0xffaa00);
      expect(hexOf(h2)).toBe(0xffaa00);
      setLock(kit, true);
      frame(kit);
      expect(hexOf(h1)).toBe(0x2dd4bf);
      expect(hexOf(h2)).toBe(0x2dd4bf);
      setLock(kit, false);
      frame(kit);
      expect(hexOf(h1)).toBe(0xffaa00);
      expect(hexOf(h2)).toBe(0xffaa00);
    } finally {
      h1.dispose();
      h2.dispose();
    }
  });

  it("writes color only on change and leaves stage boxHelper untouched", () => {
    const { kit } = makeKit(false);
    const { h1, h2 } = makePairHelpers(kit);
    const stageBox = new THREE.Box3Helper(new THREE.Box3(), new THREE.Color(0xcccc00));
    kit.boxHelper = stageBox;
    frame(kit);
    const spy1 = vi.spyOn((h1.material as THREE.LineBasicMaterial).color, "setHex");
    try {
      expect(spy1).not.toHaveBeenCalled();
      setLock(kit, true);
      frame(kit);
      frame(kit);
      frame(kit);
      expect(spy1).toHaveBeenCalledTimes(1);
      setLock(kit, false);
      frame(kit);
      expect(spy1).toHaveBeenCalledTimes(2);
      expect((stageBox.material as THREE.LineBasicMaterial).color.getHex()).toBe(0xcccc00);
    } finally {
      spy1.mockRestore();
      h1.dispose();
      h2.dispose();
      stageBox.dispose();
    }
  });

  it("recolors newly replaced selection helpers on next frame even when lock flag did not change", () => {
    const { kit } = makeKit(false);
    const { n1, h1, h2 } = makePairHelpers(kit);
    let hNew: THREE.Box3Helper | null = null;
    try {
      (kit as any).orbitPivotOnGizmo = true;
      frame(kit);
      expect(hexOf(h1)).toBe(0x2dd4bf);
      hNew = new THREE.Box3Helper(new THREE.Box3(), new THREE.Color(0xffaa00));
      kit.selectionNodes = [n1];
      kit.selectionHelpers = [hNew];
      frame(kit);
      expect(hexOf(hNew)).toBe(0x2dd4bf);
    } finally {
      h1.dispose();
      h2.dispose();
      hNew?.dispose();
    }
  });

  it("recolors legacy single selectionHelper fallback and never touches helper visibility logic", () => {
    const { kit } = makeKit(false);
    try {
      setLock(kit, true);
      frame(kit);
      expect(hexOf(kit.selectionHelper!)).toBe(0x2dd4bf);
      expect(kit.selectionHelper!.visible).toBe(true);
      setLock(kit, false);
      frame(kit);
      expect(hexOf(kit.selectionHelper!)).toBe(0xffaa00);
    } finally {
      kit.selectionHelper!.dispose();
    }
  });
});

describe("focus-driven selection box lock state", () => {
  function makeLockKit() {
    const kit = new RendererKit();
    kit.scene = new THREE.Scene();
    kit.camera = new THREE.PerspectiveCamera(75, 1, 0.1, 100);
    kit.camera.position.set(0, 0, 10);
    kit.camera.lookAt(0, 0, 0);
    kit.camera.updateMatrixWorld();
    const shadowMap = { autoUpdate: true, needsUpdate: false };
    kit.renderer = {
      render: vi.fn(() => {
        shadowMap.needsUpdate = false;
      }),
      setSize: vi.fn(),
      shadowMap,
    } as unknown as THREE.WebGLRenderer;
    kit.controls = {
      target: new THREE.Vector3(),
      update: vi.fn(() => false),
      enabled: true,
      mouseButtons: {
        LEFT: THREE.MOUSE.ROTATE,
        MIDDLE: THREE.MOUSE.DOLLY,
        RIGHT: THREE.MOUSE.PAN,
      },
    } as unknown as RendererKit["controls"];
    kit.selectedNode = null;
    kit.selectionHelper = null;
    kit.isPlayingAnim = false;
    const api = kit as any;
    return { kit, api };
  }

  function attachBox(kit: RendererKit) {
    const node = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    node.updateMatrixWorld(true);
    const helper = new THREE.Box3Helper(new THREE.Box3().setFromObject(node), new THREE.Color(0xffaa00));
    kit.selectionNodes = [node];
    kit.selectionHelpers = [helper];
    kit.selectionHelper = helper;
    kit.selectedNode = node;
    const dispose = () => {
      node.geometry.dispose();
      helper.geometry.dispose();
      (helper.material as THREE.Material).dispose();
    };
    return { node, helper, dispose };
  }

  function hexOf(helper: THREE.Box3Helper) {
    return (helper.material as THREE.LineBasicMaterial).color.getHex();
  }

  it("accepted focusCameraOnPoint tints selection box teal and refused focus leaves it orange", () => {
    const { kit } = makeLockKit();
    const { helper, dispose } = attachBox(kit);
    try {
      expect(kit.orbitPivotOnGizmo).toBe(false);
      kit.refreshSelectionBox();
      expect(hexOf(helper)).toBe(0xffaa00);
      kit.controls.enabled = false;
      expect(kit.focusCameraOnPoint(new THREE.Vector3(1, 2, 3), 0)).toBe(false);
      kit.controls.enabled = true;
      expect(kit.orbitPivotOnGizmo).toBe(false);
      expect(kit.focusCameraOnPoint(new THREE.Vector3(1, 2, 3), 0)).toBe(true);
      kit.refreshSelectionBox();
      expect(hexOf(helper)).toBe(0x2dd4bf);
      expect(kit.orbitPivotOnGizmo).toBe(true);
      expect(kit.orbitPivotCenter.toArray()).toEqual([1, 2, 3]);
    } finally {
      dispose();
    }
  });

  it("setOrbitPivotCenter resets box to orange even when pivot unchanged", () => {
    const { kit } = makeLockKit();
    const { helper, dispose } = attachBox(kit);
    try {
      (kit as any).setOrbitPivotOnGizmo(true);
      kit.refreshSelectionBox();
      expect(hexOf(helper)).toBe(0x2dd4bf);
      kit.setOrbitPivotCenter(new THREE.Vector3(2, 2, 2));
      expect(kit.orbitPivotOnGizmo).toBe(false);
      kit.refreshSelectionBox();
      expect(hexOf(helper)).toBe(0xffaa00);
    } finally {
      dispose();
    }
  });

  it("resetOrbitPivotToTarget unlocks box back to orange", () => {
    const { kit } = makeLockKit();
    const { helper, dispose } = attachBox(kit);
    try {
      (kit as any).setOrbitPivotOnGizmo(true);
      kit.controls.target.set(4, 5, 6);
      kit.resetOrbitPivotToTarget();
      expect(kit.orbitPivotCenter.toArray()).toEqual([4, 5, 6]);
      expect(kit.orbitPivotOnGizmo).toBe(false);
      kit.refreshSelectionBox();
      expect(hexOf(helper)).toBe(0xffaa00);
    } finally {
      dispose();
    }
  });

  it("resetCameraView clears the gizmo lock even when reset target equals gizmo anchor", () => {
    const kit = new RendererKit();
    kit.camera = new THREE.PerspectiveCamera(50, 1);
    kit.camera.position.set(0, 0, 20);
    const target = new THREE.Vector3(0, 0, 0);
    kit.controls = {
      target,
      reset: vi.fn(() => {
        target.set(0, 0, 0);
        kit.camera.position.set(0, 0, 30);
      }),
      update: vi.fn(),
      saveState: vi.fn(),
    } as unknown as RendererKit["controls"];
    kit.sceneSize = 10;
    vi.stubGlobal("localStorage", { setItem: vi.fn() });
    const node = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    node.updateMatrixWorld(true);
    const helper = new THREE.Box3Helper(new THREE.Box3().setFromObject(node), new THREE.Color(0xffaa00));
    kit.selectionNodes = [node];
    kit.selectionHelpers = [helper];
    kit.selectionHelper = helper;
    kit.selectedNode = node;
    try {
      (kit as any).setOrbitPivotOnGizmo(true);
      kit.refreshSelectionBox();
      expect(kit.orbitPivotOnGizmo).toBe(true);
      kit.resetCameraView();
      expect(kit.orbitPivotOnGizmo).toBe(false);
      kit.refreshSelectionBox();
      expect((helper.material as THREE.LineBasicMaterial).color.getHex()).toBe(0xffaa00);
    } finally {
      vi.unstubAllGlobals();
      node.geometry.dispose();
      helper.geometry.dispose();
      (helper.material as THREE.Material).dispose();
    }
  });
});
