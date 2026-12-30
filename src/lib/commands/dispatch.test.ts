// The production dispatch contract: what an unwired palette gets before a
// viewport or a stage exists, and the two commands a UI click guards but the
// MCP bridge does not.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(() => Promise.resolve()) }));
vi.mock("#lib/stage/stageState.svelte.js", () => {
  const stageState = {
    activeStageId: 1,
    status: "ready",
    error: null as string | null,
    stageInfo: { up_axis: "Y" } as { up_axis: string } | null,
    fetchPrimDetails: vi.fn(async () => null),
    refreshAfterEdit: vi.fn(async () => {}),
    selectPrim: vi.fn(async () => true),
    deselectPrim: vi.fn(),
    variantInventory: [] as { path: string; sets: unknown[] }[],
    refreshVariantInventory: vi.fn(async () => {}),
    setVariantSelectionAt: vi.fn(async () => null as string | null),
  };
  return { stageState };
});
vi.mock("#lib/render/renderState.svelte.js", async (importOriginal) => {
  // The mock owns the playhead, like the real module: setStageTime writes it.
  const state: { time: number | null; setStageTime: ReturnType<typeof vi.fn> } = {
    time: 5,
    setStageTime: vi.fn(async (time: number) => {
      state.time = time;
    }),
  };
  return {
    ...(await importOriginal<typeof import("#lib/render/renderState.svelte.js")>()),
    renderState: state,
  };
});
vi.mock("#lib/state/tabsState.svelte.js", () => ({
  tabsState: {
    openTab: vi.fn(async () => {}),
    closeTab: vi.fn(async () => {}),
    closeConfirmed: vi.fn(async () => {}),
  },
}));
vi.mock("#lib/state/loadOrchestrator.svelte.js", () => ({
  loadOrchestrator: { modalError: null as string | null },
}));
vi.mock("#lib/state/cameraNotice.svelte.js", () => ({
  CAMERA_NOTICE_MS: 2000,
  cameraNotice: { text: null as string | null, seq: 0 },
  showCameraNotice: vi.fn(),
  clearCameraNotice: vi.fn(),
  resetCameraNoticeTimer: vi.fn(),
}));

import { invoke } from "@tauri-apps/api/core";
import * as THREE from "three";
import { stageState } from "#lib/stage/stageState.svelte.js";
import { renderState } from "#lib/render/renderState.svelte.js";
import { tabsState } from "#lib/state/tabsState.svelte.js";
import { loadOrchestrator } from "#lib/state/loadOrchestrator.svelte.js";
import { showCameraNotice } from "#lib/state/cameraNotice.svelte.js";
import { dispatchCommand, fetchManifest, type BridgeViewer } from "./dispatch";
import { variantModalState } from "#lib/state/variantModalState.svelte.js";
import type { CameraInfo, PrimVariantSets } from "#lib/stage/types.js";

const stage = stageState as unknown as {
  activeStageId: number;
  stageInfo: { up_axis: string } | null;
  variantInventory: PrimVariantSets[];
  refreshVariantInventory: ReturnType<typeof vi.fn>;
  setVariantSelectionAt: ReturnType<typeof vi.fn>;
};
const tabs = tabsState as unknown as {
  closeTab: ReturnType<typeof vi.fn>;
  closeConfirmed: ReturnType<typeof vi.fn>;
};
const orchestrator = loadOrchestrator as unknown as { modalError: string | null };
const notice = vi.mocked(showCameraNotice);

function viewer(): BridgeViewer {
  return {
    isPlayingAnim: true,
    renderer: {},
    scene: {},
    camera: new THREE.PerspectiveCamera(75, 1, 0.1, 1000),
    controls: { target: new THREE.Vector3(), update: vi.fn() },
    fov: 75,
    pinnedCamera: null,
    pinnedCameraPath: null,
    savedView: null,
    activeCameraIndex: -1,
    usdCameras: [],
    stageCameras: [],
    sceneCenter: new THREE.Vector3(),
    sceneSize: 10,
  } as unknown as BridgeViewer;
}

beforeEach(() => {
  vi.mocked(invoke).mockClear();
  stage.activeStageId = 1;
  stage.stageInfo = { up_axis: "Y" };
  renderState.time = 5;
  tabs.closeTab.mockReset();
  tabs.closeConfirmed.mockReset();
  orchestrator.modalError = null;
  notice.mockReset();
  stage.variantInventory = [];
  stage.refreshVariantInventory.mockReset().mockResolvedValue(undefined);
  stage.setVariantSelectionAt.mockReset().mockResolvedValue(null);
  variantModalState.open = false;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("without a viewport", () => {
  it.each([
    "play",
    "pause",
    "screenshot",
    "select_node",
    "set_camera",
    "release_camera",
    "box_report",
    "cycle_camera",
  ])("rejects %s with the viewport message", async (cmd) => {
    await expect(dispatchCommand(null, cmd, {})).rejects.toThrow("no viewport available");
  });

  it("still answers status, reporting playback off", async () => {
    expect(await dispatchCommand(null, "status", {})).toEqual({
      stage_loaded: true,
      stage_id: 1,
      playing: false,
      time: 5,
    });
  });
});

describe("without a stage", () => {
  it.each([
    "inspect_scene",
    "search_objects",
    "transform_object",
    "open_variants",
    "list_variants",
    "set_variant",
  ])("rejects %s with the stage message", async (cmd) => {
    stage.activeStageId = 0;
    await expect(dispatchCommand(viewer(), cmd, {})).rejects.toThrow("no stage loaded");
  });

  it("rejects set_time with the stage message before writing the playhead", async () => {
    stage.activeStageId = 0;
    vi.mocked(renderState.setStageTime).mockClear();
    await expect(dispatchCommand(viewer(), "set_time", { time: 5 })).rejects.toThrow("no stage loaded");
    expect(renderState.setStageTime).not.toHaveBeenCalled();
  });

  it("checks the viewport before the stage", async () => {
    stage.activeStageId = 0;
    await expect(dispatchCommand(null, "select_node", { path: "/World/Cube" })).rejects.toThrow(
      "no viewport available",
    );
  });

  it("fails the manifest read the same way", async () => {
    stage.activeStageId = 0;
    await expect(fetchManifest()).rejects.toThrow("no stage loaded");
  });
});

describe("unload_scene", () => {
  it("closes through the guard when guarded and confirms directly when unguarded", async () => {
    expect(await dispatchCommand(viewer(), "unload_scene", {}, { guarded: true })).toEqual({ ok: true });
    expect(tabs.closeTab).toHaveBeenCalledWith(1);
    expect(tabs.closeConfirmed).not.toHaveBeenCalled();

    tabs.closeTab.mockClear();
    tabs.closeConfirmed.mockImplementation(async () => {
      stage.activeStageId = 0;
    });
    expect(await dispatchCommand(viewer(), "unload_scene", {})).toEqual({ ok: true });
    expect(tabs.closeConfirmed).toHaveBeenCalledWith(1);
    expect(tabs.closeTab).not.toHaveBeenCalled();
  });
});

describe("look_through_camera", () => {
  // Row-major, row-vector: translation in the last row, -Z the look axis.
  const WIDE: CameraInfo = {
    path: "/World/Cam_wide",
    name: "Cam_wide",
    projection: "perspective",
    focal_length: 24,
    horizontal_aperture: 36,
    vertical_aperture: 24,
    clipping_range: [1, 1000],
    world_transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 2, -5, 1],
  };
  const TELE: CameraInfo = { ...WIDE, path: "/World/Cam_tele", name: "Cam_tele", focal_length: 200 };

  it("lists the stage's cameras when no path is given", async () => {
    const view = viewer();
    view.stageCameras = [WIDE, TELE];
    expect(await dispatchCommand(view, "look_through_camera", {})).toEqual({
      cameras: [
        { path: "/World/Cam_wide", name: "Cam_wide", projection: "perspective" },
        { path: "/World/Cam_tele", name: "Cam_tele", projection: "perspective" },
      ],
    });
  });

  it("frames the viewer from the camera's transform and lens, and pins the view", async () => {
    const view = viewer();
    view.stageCameras = [WIDE];
    // 10 units from the controls target: the framing keeps that distance.
    view.camera.position.set(0, 0, 10);

    const result = await dispatchCommand(view, "look_through_camera", { path: "/World/Cam_wide" });

    expect(view.camera.position.toArray()).toEqual([10, 2, -5]);
    expect(view.controls.target.toArray()).toEqual([10, 2, -15]);
    expect(view.fov).toBeCloseTo(53.13, 2);
    expect((view.camera as THREE.PerspectiveCamera).fov).toBeCloseTo(53.13, 2);
    expect(view.pinnedCamera?.position.toArray()).toEqual([10, 2, -5]);
    expect(view.pinnedCamera?.target.toArray()).toEqual([10, 2, -15]);
    expect(result).toMatchObject({ ok: true, path: "/World/Cam_wide", projection: "perspective" });
  });

  it("takes the fov from the camera's own aperture and focal length", async () => {
    const view = viewer();
    view.stageCameras = [TELE];
    view.camera.position.set(0, 0, 10);

    await dispatchCommand(view, "look_through_camera", { path: "/World/Cam_tele" });

    expect(view.fov).toBeCloseTo(6.87, 2);
  });

  it("stands the pose upright and shifts it to the re-centred stage, as the lights do", async () => {
    const view = viewer();
    view.stageCameras = [WIDE];
    view.camera.position.set(0, 0, 10);
    view.sceneCenter = new THREE.Vector3(0, 0, 3);
    stage.stageInfo = { up_axis: "Z" };

    await dispatchCommand(view, "look_through_camera", { path: "/World/Cam_wide" });

    // Z-up: (10, 2, -5) stands upright to (10, -5, -2), then re-centres.
    expect(view.camera.position.toArray().map((v) => Number(v.toFixed(3)))).toEqual([10, -5, -5]);
    // The spin applies to the look axis too: -Z becomes -Y, 10 units out.
    expect(view.controls.target.toArray().map((v) => Number(v.toFixed(3)))).toEqual([10, -15, -5]);
  });

  it("falls back to the scene size when the framing distance is zero", async () => {
    const view = viewer();
    view.stageCameras = [WIDE];
    view.sceneSize = 4;
    // The viewer's camera starts on its own target: no distance to keep.
    expect(view.camera.position.toArray()).toEqual(view.controls.target.toArray());

    await dispatchCommand(view, "look_through_camera", { path: "/World/Cam_wide" });

    expect(view.controls.target.toArray()).toEqual([10, 2, -9]);
  });

  it("takes the authored clipping range onto the viewer camera", async () => {
    const view = viewer();
    view.stageCameras = [{ ...WIDE, clipping_range: [2, 500] }];
    view.camera.position.set(0, 0, 10);

    await dispatchCommand(view, "look_through_camera", { path: "/World/Cam_wide" });

    expect((view.camera as THREE.PerspectiveCamera).near).toBe(2);
    expect((view.camera as THREE.PerspectiveCamera).far).toBe(500);
  });

  it("keeps the viewer's own clipping when the camera authors none", async () => {
    const view = viewer();
    view.stageCameras = [{ ...WIDE, clipping_range: null }];
    view.camera.position.set(0, 0, 10);

    await dispatchCommand(view, "look_through_camera", { path: "/World/Cam_wide" });

    expect((view.camera as THREE.PerspectiveCamera).near).toBe(0.1);
    expect((view.camera as THREE.PerspectiveCamera).far).toBe(1000);
  });

  it.each([[[0, 500]], [[-1, 500]], [[100, 1]], [[500, 500]]])(
    "ignores a clipping range that cannot bound a view (%j)",
    async (range) => {
      const view = viewer();
      view.stageCameras = [{ ...WIDE, clipping_range: range as [number, number] }];
      view.camera.position.set(0, 0, 10);

      await dispatchCommand(view, "look_through_camera", { path: "/World/Cam_wide" });

      // A zero, negative or inverted range would crash the projection: the
      // viewer's own near/far survive it.
      expect((view.camera as THREE.PerspectiveCamera).near).toBe(0.1);
      expect((view.camera as THREE.PerspectiveCamera).far).toBe(1000);
    },
  );

  it("frames an orthographic camera without touching the fov", async () => {
    const view = viewer();
    view.stageCameras = [{ ...WIDE, projection: "orthographic" }];
    view.camera.position.set(0, 0, 10);

    const result = await dispatchCommand(view, "look_through_camera", { path: "/World/Cam_wide" });

    expect(view.camera.position.toArray()).toEqual([10, 2, -5]);
    expect(view.fov).toBe(75);
    expect(result).toMatchObject({ ok: true, projection: "orthographic", framed_only: true });
  });

  it("reports an unknown path as a command error the palette can show", async () => {
    const view = viewer();
    view.stageCameras = [WIDE];
    await expect(dispatchCommand(view, "look_through_camera", { path: "/World/Nope" })).rejects.toThrow(
      "no stage camera at /World/Nope",
    );
  });

  it("says the cameras are not loaded yet when the list is still empty", async () => {
    const view = viewer();
    view.stageCameras = [];
    await expect(dispatchCommand(view, "look_through_camera", { path: "/World/Cam_wide" })).rejects.toThrow(
      "no stage cameras loaded yet",
    );
  });
});

describe("release_camera", () => {
  const CAM: CameraInfo = {
    path: "/World/Cam_wide",
    name: "Cam_wide",
    projection: "perspective",
    focal_length: 24,
    horizontal_aperture: 36,
    vertical_aperture: 24,
    clipping_range: [2, 500],
    world_transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 2, -5, 1],
  };

  // The framing the viewer had before the pick: pose, target and lens.
  function freeView() {
    const view = viewer();
    view.camera.position.set(0, 0, 10);
    view.controls.target.set(0, 1, 0);
    return view;
  }

  it("restores the view the look-through replaced", async () => {
    const view = freeView();
    view.stageCameras = [CAM];
    await dispatchCommand(view, "look_through_camera", { path: CAM.path });

    expect(await dispatchCommand(view, "release_camera", {})).toEqual({ ok: true, released: true, fov: 75 });

    const camera = view.camera as THREE.PerspectiveCamera;
    expect(camera.position.toArray()).toEqual([0, 0, 10]);
    expect(view.controls.target.toArray()).toEqual([0, 1, 0]);
    expect(view.fov).toBe(75);
    expect(camera.fov).toBe(75);
    expect(camera.near).toBe(0.1);
    expect(camera.far).toBe(1000);
    expect(view.pinnedCamera).toBeNull();
    expect(view.pinnedCameraPath).toBeNull();
    expect(view.savedView).toBeNull();
  });

  it("keeps the view from before the FIRST pick across a second one", async () => {
    const view = freeView();
    const tele: CameraInfo = { ...CAM, path: "/World/Cam_tele", name: "Cam_tele", focal_length: 200 };
    view.stageCameras = [CAM, tele];
    await dispatchCommand(view, "look_through_camera", { path: CAM.path });
    await dispatchCommand(view, "look_through_camera", { path: tele.path });
    expect(view.fov).toBeCloseTo(6.87, 2);

    await dispatchCommand(view, "release_camera", {});

    // Not the first camera's fov or pose: the state before the first pick.
    expect(view.camera.position.toArray()).toEqual([0, 0, 10]);
    expect(view.controls.target.toArray()).toEqual([0, 1, 0]);
    expect(view.fov).toBe(75);
  });

  it("is not an error when nothing is pinned", async () => {
    const view = freeView();
    expect(await dispatchCommand(view, "release_camera", {})).toEqual({ ok: true, released: false, fov: 75 });
    expect(view.pinnedCamera).toBeNull();
    expect(view.camera.position.toArray()).toEqual([0, 0, 10]);
  });

  it("leaves the camera pose alone once an orbit cleared the saved view", async () => {
    const view = freeView();
    view.stageCameras = [CAM];
    await dispatchCommand(view, "look_through_camera", { path: CAM.path });
    const pose = view.camera.position.toArray();
    // What the controls' start listener does when the user takes the view back.
    view.savedView = null;

    expect(await dispatchCommand(view, "release_camera", {})).toMatchObject({ released: false });
    expect(view.camera.position.toArray()).toEqual(pose);
    expect(view.fov).toBeCloseTo(53.13, 2);
  });
});

describe("cycle_camera", () => {
  const CAM: CameraInfo = {
    path: "/World/Cam_wide",
    name: "Cam_wide",
    projection: "perspective",
    focal_length: 24,
    horizontal_aperture: 36,
    vertical_aperture: 24,
    clipping_range: null,
    world_transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 2, -5, 1],
  };
  const TELE: CameraInfo = { ...CAM, path: "/World/Cam_tele", name: "Cam_tele" };

  function freeView() {
    const view = viewer();
    view.camera.position.set(0, 0, 10);
    view.stageCameras = [CAM, TELE];
    return view;
  }

  it("looks through the first camera from the free camera, and names it", async () => {
    const view = freeView();

    expect(await dispatchCommand(view, "cycle_camera", {})).toEqual({
      ok: true,
      changed: true,
      path: "/World/Cam_wide",
    });
    expect(view.pinnedCameraPath).toBe("/World/Cam_wide");
    expect(notice).toHaveBeenCalledWith("Camera: Cam_wide");
  });

  it("advances to the next camera", async () => {
    const view = freeView();
    await dispatchCommand(view, "cycle_camera", {});

    expect(await dispatchCommand(view, "cycle_camera", {})).toEqual({
      ok: true,
      changed: true,
      path: "/World/Cam_tele",
    });
    expect(notice).toHaveBeenLastCalledWith("Camera: Cam_tele");
  });

  it("wraps from the last camera back to the free camera", async () => {
    const view = freeView();
    await dispatchCommand(view, "cycle_camera", {});
    await dispatchCommand(view, "cycle_camera", {});

    expect(await dispatchCommand(view, "cycle_camera", {})).toEqual({ ok: true, changed: true, path: null });
    expect(view.pinnedCameraPath).toBeNull();
    expect(view.camera.position.toArray()).toEqual([0, 0, 10]);
    expect(notice).toHaveBeenLastCalledWith("Camera: Free");
  });

  it("picks the first camera when the pinned path is no longer on the stage", async () => {
    const view = freeView();
    view.pinnedCameraPath = "/World/Gone";

    expect(await dispatchCommand(view, "cycle_camera", {})).toMatchObject({ path: "/World/Cam_wide" });
    expect(notice).toHaveBeenCalledWith("Camera: Cam_wide");
  });

  it("says so when the stage has no cameras, and changes nothing", async () => {
    const view = freeView();
    view.stageCameras = [];

    expect(await dispatchCommand(view, "cycle_camera", {})).toEqual({ ok: true, changed: false });
    expect(view.pinnedCameraPath).toBeNull();
    expect(notice).toHaveBeenCalledWith("This stage has no cameras");
  });

  it("is a silent no-op without a stage", async () => {
    stage.activeStageId = 0;

    expect(await dispatchCommand(freeView(), "cycle_camera", {})).toEqual({ ok: true, changed: false });
    expect(notice).not.toHaveBeenCalled();
  });
});

describe("frame stepping", () => {
  beforeEach(() => {
    stageState.stageInfo = { start_time_code: 0, end_time_code: 100 } as never;
    renderState.time = 10;
  });

  it("steps forward and back by one frame, pausing playback", async () => {
    const view = viewer();
    view.isPlayingAnim = true;

    expect(await dispatchCommand(view, "next_frame", {})).toEqual({ ok: true, time: 11 });
    expect(view.isPlayingAnim).toBe(false);
    expect(await dispatchCommand(view, "previous_frame", {})).toEqual({ ok: true, time: 10 });
  });

  it("steps by a signed frame count and clamps to the stage range", async () => {
    expect(await dispatchCommand(viewer(), "step_frame", { frames: 10 })).toEqual({ ok: true, time: 20 });
    expect(await dispatchCommand(viewer(), "step_frame", { frames: -100 })).toEqual({ ok: true, time: 0 });
  });

  it("rejects a step with no stage or no frame count", async () => {
    stageState.stageInfo = null;
    await expect(dispatchCommand(viewer(), "step_frame", { frames: 1 })).rejects.toThrow("no stage loaded");
    stageState.stageInfo = { start_time_code: 0, end_time_code: 100 } as never;
    await expect(dispatchCommand(viewer(), "step_frame", {})).rejects.toThrow("step_frame needs frames");
  });

  it("rejects a fractional step, as the registry and the bridge do", async () => {
    await expect(dispatchCommand(viewer(), "step_frame", { frames: 2.5 })).rejects.toThrow(
      "step_frame needs whole frames",
    );
  });
});

describe("variants", () => {
  const inventory: PrimVariantSets[] = [
    {
      path: "/World/Chair",
      sets: [{ name: "look", authored_selection: "wood", options: ["wood", "metal"] }],
    },
  ];

  it("refreshes and returns the stage's variant inventory", async () => {
    stage.refreshVariantInventory.mockImplementation(async () => {
      stage.variantInventory = inventory;
    });

    expect(await dispatchCommand(viewer(), "list_variants", {})).toEqual({ variants: inventory });
    expect(stage.refreshVariantInventory).toHaveBeenCalledTimes(1);
  });

  it("opens the variant modal when the stage has variant sets", async () => {
    stage.variantInventory = inventory;

    expect(await dispatchCommand(viewer(), "open_variants", {})).toEqual({ opened: true });
    expect(stage.refreshVariantInventory).toHaveBeenCalledTimes(1);
    expect(variantModalState.open).toBe(true);
  });

  it("rejects open_variants readably when the stage has no variant sets", async () => {
    stage.variantInventory = [];

    await expect(dispatchCommand(viewer(), "open_variants", {})).rejects.toThrow(
      "no variant sets on the active stage",
    );
    expect(variantModalState.open).toBe(false);
  });

  it("throws the backend error without refreshing", async () => {
    stage.setVariantSelectionAt.mockResolvedValue("no variant set look at /World/Chair");

    await expect(
      dispatchCommand(viewer(), "set_variant", {
        path: "/World/Chair",
        variant_set: "look",
        selection: "metal",
      }),
    ).rejects.toThrow("no variant set look");
    expect(stage.refreshVariantInventory).not.toHaveBeenCalled();
  });

  it("set_variant applies selection, refreshes inventory, and returns outcome", async () => {
    stage.setVariantSelectionAt.mockResolvedValue(null);
    stage.refreshVariantInventory.mockClear();

    expect(
      await dispatchCommand(viewer(), "set_variant", {
        path: "/World/Chair",
        variant_set: "look",
        selection: "metal",
      }),
    ).toEqual({ path: "/World/Chair", variant_set: "look", selection: "metal" });
    expect(stage.refreshVariantInventory).toHaveBeenCalled();
  });

  it("set_variant with an empty selection clears the authored selection", async () => {
    stage.setVariantSelectionAt.mockResolvedValue(null);
    stage.refreshVariantInventory.mockClear();

    expect(
      await dispatchCommand(viewer(), "set_variant", {
        path: "/World/Chair",
        variant_set: "look",
        selection: "",
      }),
    ).toEqual({ path: "/World/Chair", variant_set: "look", selection: null });
    expect(stage.refreshVariantInventory).toHaveBeenCalled();
  });
});

describe("dev-only command", () => {
  it("does not answer ping, which belongs to the bridge transport", async () => {
    await expect(dispatchCommand(viewer(), "ping", {})).rejects.toThrow("unknown command: ping");
  });

  it("rejects a command outside the set", async () => {
    await expect(dispatchCommand(viewer(), "typod", {})).rejects.toThrow("unknown command: typod");
  });
});

describe("partial transform failure", () => {
  it("refreshes after a partial transform failure", async () => {
    const state = stageState as unknown as Record<string, any>;
    const originalSet = state.setAttributeValues;
    state.setAttributeValues = vi.fn(async () => null);
    const fetch = vi.mocked(state.fetchPrimDetails as ReturnType<typeof vi.fn>);
    const refresh = vi.mocked(state.refreshAfterEdit as ReturnType<typeof vi.fn>);
    refresh.mockClear();
    const details = {
      path: "/Scene/Prim",
      type_name: "Xform",
      kind: "component",
      is_active: true,
      is_instance: false,
      is_abstract: false,
      instance_of: null,
      attributes: [
        {
          name: "xformOpOrder",
          type_name: "token[]",
          variability: "uniform",
          authored: true,
          value: { type: "token_array", data: ["xformOp:translate"] },
        },
        {
          name: "xformOp:translate",
          type_name: "double3",
          variability: "varying",
          authored: true,
          value: { type: "vec3d", data: [0, 0, 0] },
        },
      ],
      metadata: [],
      variant_sets: [],
      composition_arcs: [],
      local_transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      world_transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    };
    fetch.mockReset().mockResolvedValueOnce(details).mockRejectedValueOnce(new Error("scale failed"));
    try {
      await expect(
        dispatchCommand(viewer(), "transform_object", {
          path: "/Scene/Prim",
          position: [1, 0, 0],
          scale: [2, 2, 2],
        }),
      ).rejects.toThrow("scale failed");
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      fetch.mockReset();
      fetch.mockResolvedValue(null);
      refresh.mockReset();
      refresh.mockResolvedValue(undefined);
      if (originalSet) state.setAttributeValues = originalSet;
      else delete state.setAttributeValues;
    }
  });

  it("does not refresh when no earlier channel landed a write", async () => {
    const state = stageState as unknown as Record<string, any>;
    const fetch = vi.mocked(state.fetchPrimDetails as ReturnType<typeof vi.fn>);
    const refresh = vi.mocked(state.refreshAfterEdit as ReturnType<typeof vi.fn>);
    refresh.mockClear();
    fetch.mockReset().mockRejectedValueOnce(new Error("first channel refused"));
    try {
      await expect(
        dispatchCommand(viewer(), "transform_object", { path: "/Scene/Prim", position: [1, 0, 0] }),
      ).rejects.toThrow("first channel refused");
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      fetch.mockReset();
      fetch.mockResolvedValue(null);
      refresh.mockReset();
      refresh.mockResolvedValue(undefined);
    }
  });
});

describe("select_node prototype paths", () => {
  const selection = stageState as unknown as {
    selectPrim: ReturnType<typeof vi.fn>;
    deselectPrim: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    selection.selectPrim.mockClear();
    selection.deselectPrim.mockClear();
  });

  function selectionViewer(): BridgeViewer {
    return {
      ...viewer(),
      loadedGroup: new THREE.Group(),
      scene: new THREE.Scene(),
      selectionHelper: null,
      selectedNode: null,
    } as unknown as BridgeViewer;
  }

  it("refuses synthetic prototype view paths with the hierarchy hint", async () => {
    await expect(
      dispatchCommand(selectionViewer(), "select_node", { path: "/ChessSet/Black/Pawns/__proto_0" }),
    ).rejects.toThrow(
      "synthetic prototype view path — select the prototype child path in the Hierarchy instead",
    );
    expect(selection.selectPrim).not.toHaveBeenCalled();
  });

  it("keeps the empty-path clear branch working", async () => {
    const result = await dispatchCommand(selectionViewer(), "select_node", { path: "" });
    expect(result).toEqual({ ok: true, path: null });
    expect(selection.deselectPrim).toHaveBeenCalled();
  });

  it("resolves a prototype child path to its representative render node", async () => {
    const manifest = [
      {
        path: "/ChessSet/Black/Pawns",
        name: "Pawns",
        type_name: "PointInstancer",
        has_geometry: false,
        animated: false,
        geometry_animated: false,
        material: null,
        double_sided: false,
        prototype_paths: ["/ChessSet/Black/Pawns/Pawn"],
        prototype_instance_counts: [8],
        instances: [],
        transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        visible: true,
        children: [],
      },
    ];
    const group = new THREE.Group();
    const rep = new THREE.Group();
    rep.name = "/ChessSet/Black/Pawns/__proto_0";
    group.add(rep);
    const view = selectionViewer();
    view.loadedGroup = group;
    vi.mocked(invoke).mockResolvedValueOnce(manifest);

    const result = await dispatchCommand(view, "select_node", {
      path: "/ChessSet/Black/Pawns/Pawn",
    });
    expect(result).toEqual({ ok: true, path: "/ChessSet/Black/Pawns/Pawn" });
    expect(selection.selectPrim).toHaveBeenCalledWith("/ChessSet/Black/Pawns/Pawn");
    expect(vi.mocked(invoke)).toHaveBeenCalledTimes(1);
  });

  it("fails readably when the manifest command returns undefined synchronously", async () => {
    vi.mocked(invoke).mockImplementationOnce(() => undefined as unknown as Promise<unknown>);
    await expect(dispatchCommand(selectionViewer(), "select_node", { path: "/World/Nope" })).rejects.toThrow(
      "no render node for /World/Nope",
    );
    expect(vi.mocked(invoke)).toHaveBeenCalledTimes(1);
  });
});

describe("camera commands cancel active focus tween", () => {
  type Cancelable = { cancelCameraFocus: ReturnType<typeof vi.fn> };

  it("set_camera pose change and release_camera restore cancel active focus", async () => {
    const view = viewer();
    const cancelSpy = vi.fn();
    (view as unknown as Cancelable).cancelCameraFocus = cancelSpy;

    await dispatchCommand(view, "set_camera", { position: [1, 2, 3], target: [0, 0, 0] });
    expect(cancelSpy).toHaveBeenCalled();

    cancelSpy.mockClear();
    view.savedView = {
      position: new THREE.Vector3(0, 1, 5),
      target: new THREE.Vector3(0, 0, 0),
      fov: 75,
      near: 0.1,
      far: 100,
    };
    await dispatchCommand(view, "release_camera", {});
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    cancelSpy.mockClear();
    view.savedView = null;
    await dispatchCommand(view, "release_camera", {});
    expect(cancelSpy).not.toHaveBeenCalled();
  });

  it("look_through_camera cancels active focus while an fov-only set_camera does not", async () => {
    const view = viewer();
    const cancelSpy = vi.fn();
    (view as unknown as Cancelable).cancelCameraFocus = cancelSpy;
    const cam: CameraInfo = {
      path: "/World/Cam_wide",
      name: "Cam_wide",
      projection: "perspective",
      focal_length: 24,
      horizontal_aperture: 36,
      vertical_aperture: 24,
      clipping_range: [1, 1000],
      world_transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 2, -5, 1],
    };
    view.stageCameras = [cam];
    view.camera.position.set(0, 0, 10);

    await dispatchCommand(view, "look_through_camera", { path: cam.path });
    expect(cancelSpy).toHaveBeenCalled();

    cancelSpy.mockClear();
    await dispatchCommand(view, "set_camera", { fov: 50 });
    expect(cancelSpy).not.toHaveBeenCalled();
  });
});

describe("camera commands sync orbit pivot to view target", () => {
  type PivotSync = { resetOrbitPivotToTarget?: () => void };

  function snapshotsFor(view: BridgeViewer) {
    const snapshots: { pos: number[]; target: number[] }[] = [];
    const resetSpy = vi.fn(() => {
      snapshots.push({
        pos: view.camera.position.toArray(),
        target: view.controls.target.toArray(),
      });
    });
    (view as unknown as PivotSync).resetOrbitPivotToTarget = resetSpy;
    return { snapshots, resetSpy };
  }

  it("set_camera pose and look_through_camera sync orbit pivot after controls update", async () => {
    const view = viewer();
    const { snapshots, resetSpy } = snapshotsFor(view);

    await dispatchCommand(view, "set_camera", { position: [1, 2, 3], target: [0, 1, 0] });
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(snapshots[0].pos).toEqual([1, 2, 3]);
    expect(snapshots[0].target).toEqual([0, 1, 0]);

    resetSpy.mockClear();
    snapshots.length = 0;
    const cam: CameraInfo = {
      path: "/World/Cam_wide",
      name: "Cam_wide",
      projection: "perspective",
      focal_length: 24,
      horizontal_aperture: 36,
      vertical_aperture: 24,
      clipping_range: [1, 1000],
      world_transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 2, -5, 1],
    };
    view.stageCameras = [cam];
    view.camera.position.set(0, 0, 10);

    await dispatchCommand(view, "look_through_camera", { path: cam.path });
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(snapshots[0].pos).toEqual(view.camera.position.toArray());
    expect(snapshots[0].target).toEqual(view.controls.target.toArray());
  });

  it("release_camera with saved view syncs orbit pivot after restore while fov-only set_camera does not", async () => {
    const view = viewer();
    const { snapshots, resetSpy } = snapshotsFor(view);
    view.savedView = {
      position: new THREE.Vector3(2, 3, 4),
      target: new THREE.Vector3(0, 0, 1),
      fov: 70,
      near: 0.1,
      far: 100,
    };

    await dispatchCommand(view, "release_camera", {});
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(snapshots[0].pos).toEqual([2, 3, 4]);
    expect(snapshots[0].target).toEqual([0, 0, 1]);

    resetSpy.mockClear();
    await dispatchCommand(view, "set_camera", { fov: 50 });
    expect(resetSpy).not.toHaveBeenCalled();
  });
});
