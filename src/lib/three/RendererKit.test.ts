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

describe("orbit around selection", () => {
  function makeOrbitKit() {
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
      update: vi.fn(() => true),
      enabled: true,
    } as unknown as RendererKit["controls"];
    kit.selectedNode = null;
    kit.selectionHelper = null;
    kit.isPlayingAnim = false;
    return { kit, target };
  }

  it("copies the selection center into the orbit target only during a drag", () => {
    const { kit, target } = makeOrbitKit();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    mesh.position.set(10, 2, -5);
    kit.scene.add(mesh);
    kit.selectedNode = mesh;

    kit.orbitDragging = true;
    frame(kit);

    expect(target.x).toBeCloseTo(10, 6);
    expect(target.y).toBeCloseTo(2, 6);
    expect(target.z).toBeCloseTo(-5, 6);
  });

  it("keeps the orbit target untouched outside an active drag", () => {
    const { kit, target } = makeOrbitKit();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    mesh.position.set(10, 2, -5);
    kit.scene.add(mesh);
    kit.selectedNode = mesh;

    frame(kit);
    frame(kit);

    expect(target.toArray()).toEqual([0, 0, 0]);
  });

  it("moves the target with WASD after an orbit ends without snapping back", () => {
    const { kit, target } = makeOrbitKit();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    mesh.position.set(10, 2, -5);
    kit.scene.add(mesh);
    kit.selectedNode = mesh;
    kit.orbitDragging = true;
    frame(kit);
    const orbitCenter = target.clone();

    kit.orbitDragging = false;
    const beforeCam = kit.camera.position.clone();
    const beforeTarget = target.clone();
    kit.keysPressed.add(controlsState.keybindings.forward);
    frame(kit);
    frame(kit);
    kit.keysPressed.clear();

    const cameraDelta = kit.camera.position.clone().sub(beforeCam);
    const targetDelta = target.clone().sub(beforeTarget);
    expect(cameraDelta.length()).toBeGreaterThan(0);
    expect(targetDelta.x).toBeCloseTo(cameraDelta.x, 6);
    expect(targetDelta.y).toBeCloseTo(cameraDelta.y, 6);
    expect(targetDelta.z).toBeCloseTo(cameraDelta.z, 6);
    expect(target.distanceTo(orbitCenter)).toBeGreaterThan(0);
  });

  it("uses orbitNodesProvider over selectedNode", () => {
    const { kit, target } = makeOrbitKit();
    const meshA = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    const meshB = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    meshB.position.set(4, 0, 0);
    kit.scene.add(meshA);
    kit.scene.add(meshB);
    kit.selectedNode = meshA;
    kit.orbitNodesProvider = () => [meshA, meshB];

    kit.orbitDragging = true;
    frame(kit);

    expect(target.x).toBeCloseTo(2, 6);
    expect(target.y).toBeCloseTo(0, 6);
    expect(target.z).toBeCloseTo(0, 6);
  });

  it("ignores orbit tracking while a USD camera is active", () => {
    const { kit, target } = makeOrbitKit();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    mesh.position.set(10, 2, -5);
    kit.scene.add(mesh);
    kit.selectedNode = mesh;
    kit.orbitDragging = true;
    kit.activeCameraIndex = 0;
    kit.usdCameras = [new THREE.PerspectiveCamera()];

    frame(kit);

    expect(target.toArray()).toEqual([0, 0, 0]);
  });

  describe("gizmo drag gating", () => {
    it("holds the camera target while OrbitControls is disabled and clears the orbit latch", () => {
      const { kit, target } = makeOrbitKit();
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
      mesh.position.set(10, 2, -5);
      kit.scene.add(mesh);
      kit.selectedNode = mesh;
      target.set(7, 8, 9);
      kit.controls.enabled = false;
      kit.orbitDragging = true;

      frame(kit);

      expect(target.toArray()).toEqual([7, 8, 9]);
      expect(kit.orbitDragging).toBe(false);
    });

    it("still tracks the selection pivot while OrbitControls is enabled", () => {
      const { kit, target } = makeOrbitKit();
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
      mesh.position.set(10, 2, -5);
      kit.scene.add(mesh);
      kit.selectedNode = mesh;
      target.set(7, 8, 9);
      kit.orbitDragging = true;

      frame(kit);

      expect(target.x).toBeCloseTo(10, 6);
      expect(target.y).toBeCloseTo(2, 6);
      expect(target.z).toBeCloseTo(-5, 6);
      expect(kit.orbitDragging).toBe(true);
    });
  });
});
