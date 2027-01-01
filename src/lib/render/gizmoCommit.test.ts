// Per-frame gizmo follow + pause-on-drag-start: the gizmo rides the
// animated prim like the orange selection box does, and a drag started
// during playback commits from fresh details (the pause catch-up is
// async, so the commit must await it).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as THREE from "three";

vi.mock("#lib/stage/stageState.svelte.js", () => {
  const stageState = {
    activeStageId: 1,
    selectedPath: "/Scene/Prim" as string | null,
    selectedPaths: [] as string[],
    details: null as unknown,
    refreshSelectedDetails: vi.fn(async () => {}),
    setAttributeValues: vi.fn(async () => null),
    setAttributeValuesBatch: vi.fn(async () => null as string | null),
    fetchPrimDetails: vi.fn(async () => null as PrimDetails | null),
    refreshAfterEdit: vi.fn(async () => {}),
  };
  return { stageState };
});

vi.mock("#lib/render/sceneIntegration.js", () => ({
  refreshSceneAfterEdit: vi.fn(async () => {}),
}));

vi.mock("#lib/platform/commands.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/platform/commands.js")>();
  return {
    ...actual,
    // Default resolves details with no matching default op so existing timing
    // tests see no op; keyframe tests set their own resolved/rejected values.
    getPrimDetails: vi.fn(async (_stageId: number, path: string) => ({
      path,
      type_name: "Xform",
      kind: "component",
      is_active: true,
      is_instance: false,
      is_abstract: false,
      instance_of: null,
      attributes: [],
      metadata: [],
      variant_sets: [],
      composition_arcs: [],
      local_transform: null,
      world_transform: null,
    })),
  };
});

import { stageState } from "#lib/stage/stageState.svelte.js";
import { renderState } from "#lib/render/renderState.svelte.js";
import { matricesClose } from "#lib/render/xformOps.js";
import { RendererKit } from "#lib/three/RendererKit.svelte.js";
import type { PrimDetails } from "#lib/stage/types.js";
import {
  authorLocalTransform,
  disposeGizmo,
  frameSyncGizmo,
  gateCommitStageRefresh,
  gizmoPolicy,
  initGizmo,
  syncGizmoAnchor,
} from "./gizmoCommit.svelte";
import { refreshSceneAfterEdit } from "#lib/render/sceneIntegration.js";
import { setGizmoPrototypeContext } from "./gizmoCommit.svelte";
import { gizmoWorldMatrix } from "./gizmoCommit.svelte";
import * as gizmoCommitNs from "./gizmoCommit.svelte";
import { getPrimDetails } from "#lib/platform/commands.js";

const stage = stageState as unknown as {
  activeStageId: number;
  selectedPath: string | null;
  selectedPaths: string[];
  details: PrimDetails | null;
  refreshSelectedDetails: ReturnType<typeof vi.fn>;
  setAttributeValues: ReturnType<typeof vi.fn>;
  setAttributeValuesBatch: ReturnType<typeof vi.fn>;
  fetchPrimDetails: ReturnType<typeof vi.fn>;
  refreshAfterEdit: ReturnType<typeof vi.fn>;
};

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function translateMatrix(x: number): THREE.Matrix4 {
  return new THREE.Matrix4().makeTranslation(x, 0, 0);
}

function translateArray(x: number): number[] {
  return [...IDENTITY.slice(0, 12), x, 0, 0, 1];
}

// A prim whose only authored op is a translate: enough for the commit path
// to author one op value.
function detailsAt(x: number): PrimDetails {
  return {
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
        value: { type: "vec3d", data: [x, 0, 0] },
      },
    ],
    metadata: [],
    variant_sets: [],
    composition_arcs: [],
    local_transform: translateArray(x),
    world_transform: translateArray(x),
  };
}

// The camera/scene/orbit triple plus the per-frame pose source the gizmo
// policy reads; the domElement only needs the listener surface. The box
// rescan entry point is a spy: the drag-start pin below uses a real kit.
function makeViewer(node: THREE.Object3D | null): RendererKit {
  const domElement = {
    addEventListener: () => {},
    removeEventListener: () => {},
    style: {},
  };
  return {
    camera: new THREE.PerspectiveCamera(),
    renderer: { domElement },
    scene: new THREE.Scene(),
    controls: { enabled: true },
    loadedGroup: null,
    selectionHelper: null,
    selectedNode: node,
    isPlayingAnim: false,
    refreshSelectionBox: vi.fn(),
  } as unknown as RendererKit;
}

function proxy(): THREE.Object3D {
  return gizmoPolicy.kit!.controls.object as THREE.Object3D;
}

function commit(start: number, end: number): Promise<void> {
  return gizmoPolicy.kit!.onCommit!({
    startWorld: translateMatrix(start),
    endWorld: translateMatrix(end),
  }) as unknown as Promise<void>;
}

beforeEach(() => {
  renderState.hasAnimated = false;
  renderState.time = null;
  stage.selectedPath = "/Scene/Prim";
  stage.selectedPaths = [];
  stage.details = null;
  stage.setAttributeValuesBatch.mockClear();
  stage.fetchPrimDetails.mockClear();
  stage.refreshSelectedDetails.mockReset();
  stage.refreshSelectedDetails.mockResolvedValue(undefined);
  stage.setAttributeValues.mockReset();
  stage.setAttributeValues.mockResolvedValue(null);
  stage.refreshAfterEdit.mockReset();
  stage.refreshAfterEdit.mockResolvedValue(undefined);
});

afterEach(() => {
  disposeGizmo();
  stage.selectedPaths = [];
});

describe("frameSyncGizmo", () => {
  it("follows the selected node every frame, anchored on the selection box", () => {
    const group = new THREE.Group();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    mesh.position.set(100, 10, 0);
    group.add(mesh);
    const viewer = makeViewer(group);
    const box = new THREE.Box3().setFromObject(group, true);
    viewer.selectionHelper = { box } as unknown as THREE.Box3Helper;
    stage.details = detailsAt(0);
    initGizmo(viewer, () => "translate");
    expect(viewer.onFrameGizmoSync).toBeTypeOf("function");

    const setFromObject = vi.spyOn(THREE.Box3.prototype, "setFromObject");
    frameSyncGizmo(viewer);
    expect(proxy().position.x).toBeCloseTo(100, 6);
    expect(proxy().position.y).toBeCloseTo(10, 6);

    // A static prim re-synced every frame must not drift.
    frameSyncGizmo(viewer);
    expect(proxy().position.x).toBeCloseTo(100, 6);
    expect(proxy().position.y).toBeCloseTo(10, 6);

    // The node animates and the renderer recomputes the helper box in the
    // same frame block: the gizmo rides along through the frame hook.
    group.position.set(0, 50, 0);
    group.updateMatrixWorld(true);
    box.setFromObject(group, true);
    setFromObject.mockClear();
    viewer.onFrameGizmoSync!();
    expect(proxy().position.y).toBeCloseTo(60, 6);
    // No second subtree traversal for the anchor.
    expect(setFromObject).not.toHaveBeenCalled();
    setFromObject.mockRestore();
  });

  it("keeps the drag latch: no re-anchor while dragging", () => {
    const node = new THREE.Object3D();
    const viewer = makeViewer(node);
    const box = new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(2, 2, 2));
    viewer.selectionHelper = { box } as unknown as THREE.Box3Helper;
    stage.details = detailsAt(0);
    initGizmo(viewer, () => "translate");
    frameSyncGizmo(viewer);
    const anchorPose = proxy().position.clone();
    expect(anchorPose.x).toBeCloseTo(1, 6);

    // A drag owns the pose: the drag-start latch must not be disturbed.
    node.position.set(9, 9, 9);
    node.updateMatrixWorld(true);
    gizmoPolicy.kit!.controls.dragging = true;
    frameSyncGizmo(viewer);
    expect(proxy().position.equals(anchorPose)).toBe(true);
  });

  it("leaves the pose alone without a selection or with a closed gate", () => {
    const node = new THREE.Object3D();
    const viewer = makeViewer(node);
    viewer.selectionHelper = {
      box: new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(2, 2, 2)),
    } as unknown as THREE.Box3Helper;
    stage.details = detailsAt(0);
    initGizmo(viewer, () => "translate");
    frameSyncGizmo(viewer);
    // The closed gate now detaches, so hold the proxy itself.
    const p = proxy();
    const anchorPose = p.position.clone();

    // A sync would move the proxy to this pose if it ran.
    node.position.set(9, 9, 9);
    node.updateMatrixWorld(true);

    viewer.selectedNode = null;
    frameSyncGizmo(viewer);
    expect(p.position.equals(anchorPose)).toBe(true);

    // Details gone: the gate closes.
    viewer.selectedNode = node;
    stage.details = null;
    frameSyncGizmo(viewer);
    expect(p.position.equals(anchorPose)).toBe(true);
  });

  it("detaches on a closed gate so the gizmo leaves with the selection", () => {
    // The anchor effect usually hides the gizmo when the selection
    // clears; the per-frame sync guarantees it, so a close, a tab switch
    // or a vanished prim never leaves the gizmo over an empty view.
    const node = new THREE.Object3D();
    const viewer = makeViewer(node);
    stage.details = detailsAt(0);
    initGizmo(viewer, () => "translate");
    frameSyncGizmo(viewer);
    expect(gizmoPolicy.kit!.controls.object).toBeTypeOf("object");

    viewer.selectedNode = null;
    frameSyncGizmo(viewer);
    expect(gizmoPolicy.kit!.controls.object).toBeUndefined();
    expect((gizmoPolicy.kit!.controls as any)._root.visible).toBe(false);

    // The gate alone closes too: selection kept, details gone.
    viewer.selectedNode = node;
    frameSyncGizmo(viewer);
    expect(gizmoPolicy.kit!.controls.object).toBeTypeOf("object");
    stage.details = null;
    frameSyncGizmo(viewer);
    expect(gizmoPolicy.kit!.controls.object).toBeUndefined();
  });
});

describe("syncGizmoAnchor", () => {
  it("leaves the proxy alone mid-drag and re-anchors once the drag ends", () => {
    // An empty node has no bbox, so the pose comes straight from details.
    const viewer = makeViewer(new THREE.Object3D());
    stage.details = detailsAt(0);
    initGizmo(viewer, () => "translate");
    syncGizmoAnchor(viewer, "translate");
    const anchorPose = proxy().position.clone();
    expect(anchorPose.x).toBeCloseTo(0, 6);

    // The pause catch-up lands mid-drag: re-attaching would snap the proxy
    // back and corrupt the commit math.
    gizmoPolicy.kit!.controls.dragging = true;
    stage.details = detailsAt(5);
    syncGizmoAnchor(viewer, "translate");
    expect(proxy().position.equals(anchorPose)).toBe(true);

    // Drag over: the same sync restores the pose from fresh data.
    gizmoPolicy.kit!.controls.dragging = false;
    syncGizmoAnchor(viewer, "translate");
    expect(proxy().position.x).toBeCloseTo(5, 6);
  });
});

describe("stale stack guard", () => {
  it("refuses a commit whose details went stale mid-drag", async () => {
    // The drag started at world 5, but the details still describe the
    // pre-drag pose (a superseded refresh): authoring from them would
    // write ops computed against the wrong stack. No writes may land.
    const viewer = makeViewer(new THREE.Object3D());
    stage.details = detailsAt(1);
    initGizmo(viewer, () => "translate");

    await commit(5, 8);

    expect(stage.setAttributeValues).not.toHaveBeenCalled();
    expect(stage.refreshAfterEdit).not.toHaveBeenCalled();
    expect(gizmoPolicy.error).toContain("selection changed during the drag");
  });

  it("commits when the fresh details match the drag-start pose", async () => {
    const viewer = makeViewer(new THREE.Object3D());
    stage.details = detailsAt(5);
    initGizmo(viewer, () => "translate");

    await commit(5, 8);

    expect(gizmoPolicy.error).toBeNull();
    expect(stage.setAttributeValues).toHaveBeenCalledTimes(1);
    expect(stage.setAttributeValues).toHaveBeenCalledWith(
      [{ name: "xformOp:translate", value: { type: "double3", data: [8, 0, 0] }, time: null }],
      "/Scene/Prim",
      1,
      [],
    );
  });
});

describe("a commit refresh that throws never keeps the lock", () => {
  it("restores the controls and lets the next commit author", async () => {
    const viewer = makeViewer(new THREE.Object3D());
    stage.details = detailsAt(5);
    initGizmo(viewer, () => "translate");
    // The commit's own stage event lands mid-write, so the finally drains it
    // and awaits the scene refresh — which throws here.
    stage.setAttributeValues.mockImplementation(async () => {
      gateCommitStageRefresh(["/Scene/Prim"]);
      return null;
    });
    vi.mocked(refreshSceneAfterEdit).mockRejectedValueOnce(new Error("scene rebuild failed"));

    await commit(5, 8);

    expect(refreshSceneAfterEdit).toHaveBeenCalled();
    expect(gizmoPolicy.kit!.controls.enabled).toBe(true);
    // The commit lock cleared: the gate no longer swallows events and the
    // gizmo's next drag authors (details refreshed, as a real commit does).
    stage.setAttributeValues.mockReset();
    stage.setAttributeValues.mockResolvedValue(null);
    stage.details = detailsAt(8);
    await commit(8, 9);
    expect(stage.setAttributeValues).toHaveBeenCalledTimes(1);
    expect(gateCommitStageRefresh(["/Scene/Prim"])).toBe(false);
  });
});

describe("hybrid authoring time", () => {
  it("authors op values at the default time on a static stage", async () => {
    // Static stage: default-time writes keep the rust caches warm and
    // author no phantom time samples.
    const viewer = makeViewer(new THREE.Object3D());
    stage.details = detailsAt(5);
    initGizmo(viewer, () => "translate");

    await commit(5, 8);

    expect(stage.setAttributeValues).toHaveBeenCalledWith(
      [{ name: "xformOp:translate", value: { type: "double3", data: [8, 0, 0] }, time: null }],
      "/Scene/Prim",
      1,
      [],
    );
  });

  it("authors an outer base offset at the default time on an animated stage", async () => {
    renderState.hasAnimated = true;
    renderState.time = 5;
    const viewer = makeViewer(new THREE.Object3D());
    stage.details = detailsAt(5);
    initGizmo(viewer, () => "translate");

    await commit(5, 8);

    expect(stage.setAttributeValues).toHaveBeenCalledTimes(1);
    const writes = stage.setAttributeValues.mock.calls[0][0] as Array<{
      name: string;
      time: number | null;
    }>;
    expect(writes.every((w) => w.time === null)).toBe(true);
    expect(writes.map((w) => w.name)).toEqual(["xformOp:transform:gizmo", "xformOpOrder"]);
  });
});

describe("pause on gizmo drag start", () => {
  it("re-anchors the gizmo from the live box before the drag latch", () => {
    // Real kit: the anchor read is the point here. The frame loop keeps the
    // box on the selected node's pose while playback runs, so a drag begun
    // mid-playback must latch the pose it starts from.
    const kit = new RendererKit();
    const node = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    node.updateMatrixWorld(true);
    kit.scene = new THREE.Scene();
    kit.camera = new THREE.PerspectiveCamera();
    kit.renderer = {
      domElement: { addEventListener: () => {}, removeEventListener: () => {}, style: {} },
    } as unknown as THREE.WebGLRenderer;
    kit.controls = { enabled: true } as unknown as RendererKit["controls"];
    kit.selectedNode = node;
    kit.selectionHelper = new THREE.Box3Helper(new THREE.Box3(), new THREE.Color());
    kit.isPlayingAnim = true;
    stage.details = detailsAt(0);
    initGizmo(kit, () => "translate");

    kit.refreshSelectionBox();
    frameSyncGizmo(kit);
    expect(proxy().position.x).toBeCloseTo(0, 6);

    // Poses land during playback; the frame loop rescans the box, so the
    // knob follows them.
    node.position.set(10, 0, 0);
    node.updateMatrixWorld(true);
    kit.refreshSelectionBox();
    frameSyncGizmo(kit);
    expect(proxy().position.x).toBeCloseTo(10, 6);

    gizmoPolicy.kit!.onDragStart!();

    expect(kit.isPlayingAnim).toBe(false);
    expect(proxy().position.x).toBeCloseTo(10, 6);
  });

  it("pauses playback and commits from fresh details", async () => {
    const viewer = makeViewer(new THREE.Object3D());
    viewer.isPlayingAnim = true;
    // Stale pose: playback suppressed the details refresh.
    stage.details = detailsAt(1);
    initGizmo(viewer, () => "translate");

    // The gizmo's own pointerdown fires this (see transformGizmo); the
    // policy body is what the pause is pinned on here.
    gizmoPolicy.kit!.onDragStart!();
    expect(viewer.isPlayingAnim).toBe(false);
    // The pause only stops playback: the commit refreshes on its own.
    expect(stage.refreshSelectedDetails).not.toHaveBeenCalled();

    // The pause catch-up is async: hold it open to pin the ordering.
    let release!: () => void;
    stage.refreshSelectedDetails.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = () => {
            stage.details = detailsAt(5);
            resolve();
          };
        }),
    );

    // The drag moved the prim +3 from its animated pose at 5.
    const pending = commit(5, 8);
    expect(stage.refreshSelectedDetails).toHaveBeenCalledTimes(1);
    expect(stage.setAttributeValues).not.toHaveBeenCalled();

    release();
    await pending;
    // Fresh details (5) + the +3 delta: the stale 1 would author 4.
    expect(stage.setAttributeValues).toHaveBeenCalledWith(
      [{ name: "xformOp:translate", value: { type: "double3", data: [8, 0, 0] }, time: null }],
      "/Scene/Prim",
      1,
      [],
    );
  });

  it("commits from fresh details after a manual pause too", async () => {
    // The user paused with the button and grabbed the gizmo inside the
    // catch-up window: no drag-start pause fires here, details are stale.
    const viewer = makeViewer(new THREE.Object3D());
    viewer.isPlayingAnim = false;
    stage.details = detailsAt(1);
    initGizmo(viewer, () => "translate");

    let release!: () => void;
    stage.refreshSelectedDetails.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = () => {
            stage.details = detailsAt(5);
            resolve();
          };
        }),
    );

    const pending = commit(5, 8);
    expect(stage.refreshSelectedDetails).toHaveBeenCalledTimes(1);
    expect(stage.setAttributeValues).not.toHaveBeenCalled();

    release();
    await pending;
    // Fresh details (5) + the +3 delta: the stale 1 would author 4.
    expect(stage.setAttributeValues).toHaveBeenCalledWith(
      [{ name: "xformOp:translate", value: { type: "double3", data: [8, 0, 0] }, time: null }],
      "/Scene/Prim",
      1,
      [],
    );

    // Unconditional per commit, not a latch: a later commit refreshes again.
    stage.refreshSelectedDetails.mockReset();
    stage.refreshSelectedDetails.mockResolvedValue(undefined);
    await commit(5, 8);
    expect(stage.refreshSelectedDetails).toHaveBeenCalledTimes(1);
  });
});

describe("commit selection pin", () => {
  it("restores the drag-start node when selection changes during the write", async () => {
    const nodeA = new THREE.Object3D();
    const nodeB = new THREE.Object3D();
    nodeB.matrixAutoUpdate = false;
    nodeB.matrix.makeTranslation(9, 0, 0);
    const viewer = makeViewer(nodeA);
    stage.details = detailsAt(0);
    initGizmo(viewer, () => "translate");
    gizmoPolicy.kit!.onDragStart!();
    nodeA.matrixAutoUpdate = false;
    nodeA.matrix.makeTranslation(5, 0, 0);
    stage.setAttributeValues.mockResolvedValueOnce("write failed");
    stage.refreshSelectedDetails.mockImplementationOnce(async () => {
      viewer.selectedNode = nodeB;
    });
    await commit(0, 8);
    expect(nodeA.matrix.elements[12]).toBeCloseTo(0, 6);
    expect(nodeB.matrix.elements[12]).toBeCloseTo(9, 6);
  });

  it("refuses to write when the stage changes while refreshing details", async () => {
    const viewer = makeViewer(new THREE.Object3D());
    stage.details = detailsAt(5);
    initGizmo(viewer, () => "translate");
    stage.refreshSelectedDetails.mockImplementationOnce(async () => {
      stage.activeStageId = 2;
    });
    try {
      await commit(5, 8);
      expect(stage.setAttributeValues).not.toHaveBeenCalled();
      expect(stage.refreshAfterEdit).not.toHaveBeenCalled();
      expect(gizmoPolicy.error).toContain("selection changed during the drag");
    } finally {
      stage.activeStageId = 1;
    }
  });
});

describe("authorLocalTransform", () => {
  it("refuses instance proxy details without writing", async () => {
    const details = { ...detailsAt(0), is_instance_proxy: true };
    await expect(authorLocalTransform(details, "translate", translateArray(3))).resolves.toBe(
      "inside a shared instance — transform the instance root or edit its prototype",
    );
    expect(stage.setAttributeValues).not.toHaveBeenCalled();
  });

  it("authors a transform on an instance root", async () => {
    const details = {
      ...detailsAt(0),
      is_instance: true,
      is_instance_proxy: false,
      instance_of: "/__Prototype_1",
    };
    await expect(authorLocalTransform(details, "translate", translateArray(3))).resolves.toBeNull();
    expect(stage.setAttributeValues).toHaveBeenCalledTimes(1);
  });
});

describe("unified write timing", () => {
  afterEach(() => {
    gizmoPolicy.timing = "auto";
    renderState.hasAnimated = false;
    renderState.time = null;
  });

  function lastWrites(): Array<{ name: string; time: number | null }> {
    return (stage.setAttributeValues.mock.calls.at(-1)?.[0] ?? []) as Array<{
      name: string;
      time: number | null;
    }>;
  }

  it("authors at the playhead on a static stage when timing is playhead", async () => {
    renderState.hasAnimated = false;
    renderState.time = 15;
    gizmoPolicy.timing = "playhead";
    stage.setAttributeValues.mockClear();

    await expect(authorLocalTransform(detailsAt(0), "translate", translateArray(8))).resolves.toBeNull();

    expect(lastWrites().find((w) => w.name === "xformOp:translate")?.time).toBe(15);
  });

  it("authors at the default time on an animated stage when timing is default", async () => {
    renderState.hasAnimated = true;
    renderState.time = 15;
    gizmoPolicy.timing = "default";
    stage.setAttributeValues.mockClear();

    await expect(authorLocalTransform(detailsAt(0), "translate", translateArray(8))).resolves.toBeNull();

    expect(lastWrites().find((w) => w.name === "xformOp:translate")?.time).toBeNull();
  });

  it("keeps xformOpOrder at the default time while new ops follow the timing policy", async () => {
    renderState.hasAnimated = false;
    renderState.time = 15;
    gizmoPolicy.timing = "playhead";
    stage.setAttributeValues.mockClear();
    const details = {
      ...detailsAt(0),
      attributes: [],
      local_transform: [...IDENTITY],
      world_transform: [...IDENTITY],
    };

    await expect(authorLocalTransform(details, "translate", translateArray(8))).resolves.toBeNull();

    const writes = lastWrites();
    expect(writes.find((w) => w.name === "xformOp:translate")?.time).toBe(15);
    expect(writes.find((w) => w.name === "xformOpOrder")?.time).toBeNull();
  });

  it("keeps drag commits at the default time on an animated stage regardless of timing", async () => {
    renderState.hasAnimated = true;
    renderState.time = 15;
    gizmoPolicy.timing = "playhead";
    const viewer = makeViewer(new THREE.Object3D());
    stage.details = detailsAt(5);
    initGizmo(viewer, () => "translate");
    gizmoPolicy.kit!.onDragStart!();
    stage.setAttributeValues.mockClear();

    await commit(5, 8);

    const writes = lastWrites();
    expect(writes.some((w) => w.name === "xformOp:transform:gizmo")).toBe(true);
    expect(writes.every((w) => w.time === null)).toBe(true);
    expect(writes.some((w) => w.name === "xformOp:translate")).toBe(false);
  });
});

describe("setGizmoPrototypeContext", () => {
  afterEach(() => {
    setGizmoPrototypeContext(null, null);
  });

  it("publishes the prototype warning while a prototype context is active", () => {
    setGizmoPrototypeContext("/ChessSet/Black/Pawns/Pawn", {
      instancerPath: "/ChessSet/Black/Pawns",
      prototypePath: "/ChessSet/Black/Pawns/Pawn",
      prototypeTreePath: "/ChessSet/Black/Pawns/Pawn",
      protoIndex: 0,
      instanceCount: 8,
    });
    expect(gizmoPolicy.prototypeWarning).toBe(
      "Prototype edit — affects 8 instances of /ChessSet/Black/Pawns/Pawn",
    );

    setGizmoPrototypeContext(null, null);
    expect(gizmoPolicy.prototypeWarning).toBeNull();
  });
});

describe("prototype drag start world", () => {
  const PROTOTYPE_PATH = "/Inst/Pawn";
  const prototypeCtx = {
    instancerPath: "/Inst",
    prototypePath: PROTOTYPE_PATH,
    prototypeTreePath: PROTOTYPE_PATH,
    protoIndex: 0,
    instanceCount: 8,
  };

  afterEach(() => {
    setGizmoPrototypeContext(null, null);
    stage.selectedPath = "/Scene/Prim";
    stage.details = null;
    gizmoPolicy.error = null;
  });

  function prototypeViewer(): RendererKit {
    const group = new THREE.Group();
    group.position.set(5, 1, -3);
    const rep = new THREE.Group();
    rep.name = "/Inst/__proto_0";
    rep.position.set(9, 9, 9);
    group.add(rep);
    group.updateMatrixWorld(true);
    const viewer = makeViewer(rep);
    viewer.loadedGroup = group;
    return viewer;
  }

  function prototypeDetails(): PrimDetails {
    const local = new THREE.Matrix4().makeTranslation(0, 0, -2);
    const details = detailsAt(0);
    details.path = PROTOTYPE_PATH;
    details.local_transform = local.toArray();
    details.world_transform = local.toArray();
    details.attributes[1] = {
      ...details.attributes[1],
      value: { type: "vec3d", data: [0, 0, -2] },
    };
    return details;
  }

  it("composes the loaded group with the prototype child's USD world, not the wrapper node", () => {
    const viewer = prototypeViewer();
    stage.selectedPath = PROTOTYPE_PATH;
    stage.details = prototypeDetails();
    setGizmoPrototypeContext(PROTOTYPE_PATH, prototypeCtx);

    const world = gizmoWorldMatrix(viewer)!;
    expect(world.toArray()).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 1, -5, 1]);
  });

  it("attaches the proxy to that world and the commit passes the stale guard", async () => {
    const viewer = prototypeViewer();
    stage.selectedPath = PROTOTYPE_PATH;
    stage.details = prototypeDetails();
    setGizmoPrototypeContext(PROTOTYPE_PATH, prototypeCtx);
    initGizmo(viewer, () => "translate");

    gizmoPolicy.kit!.onDragStart!();
    const proxyNode = gizmoPolicy.kit!.controls.object as THREE.Object3D;
    proxyNode.updateMatrixWorld(true);
    const startWorld = proxyNode.matrixWorld.clone();
    const endWorld = new THREE.Matrix4().makeTranslation(1, 0, 0).multiply(startWorld);
    await (gizmoPolicy.kit!.onCommit!({ startWorld, endWorld }) as unknown as Promise<void>);

    expect(gizmoPolicy.error).toBeNull();
    expect(stage.setAttributeValues).toHaveBeenCalledTimes(1);
    expect(stage.setAttributeValues).toHaveBeenCalledWith(
      [{ name: "xformOp:translate", value: { type: "double3", data: [1, 0, -2] }, time: null }],
      PROTOTYPE_PATH,
      1,
      [],
    );
  });
});

describe("prototype drag preview delta", () => {
  const PROTOTYPE_PATH = "/Inst/Pawn";
  const prototypeCtx = {
    instancerPath: "/Inst",
    prototypePath: PROTOTYPE_PATH,
    prototypeTreePath: PROTOTYPE_PATH,
    protoIndex: 0,
    instanceCount: 8,
  };

  afterEach(() => {
    setGizmoPrototypeContext(null, null);
    stage.selectedPath = "/Scene/Prim";
    stage.details = null;
    gizmoPolicy.error = null;
  });

  function setupPrototypeDrag() {
    const group = new THREE.Group();
    group.position.set(5, 1, -3);
    const rep = new THREE.Group();
    rep.name = "/Inst/__proto_0";
    group.add(rep);
    group.updateMatrixWorld(true);
    const viewer = makeViewer(rep);
    viewer.loadedGroup = group;
    stage.selectedPath = PROTOTYPE_PATH;
    const local = new THREE.Matrix4().makeTranslation(0, 0, -2);
    const details = detailsAt(0);
    details.path = PROTOTYPE_PATH;
    details.local_transform = local.toArray();
    details.world_transform = local.toArray();
    details.attributes[1] = {
      ...details.attributes[1],
      value: { type: "vec3d", data: [0, 0, -2] },
    };
    stage.details = details;
    setGizmoPrototypeContext(PROTOTYPE_PATH, prototypeCtx);
    initGizmo(viewer, () => "translate");
    return { viewer, rep };
  }

  it("keeps the wrapper pose on the first preview frame despite a non-identity prototype transform", () => {
    const { viewer, rep } = setupPrototypeDrag();
    const preDragLocal = rep.matrix.clone();
    const startWorld = gizmoWorldMatrix(viewer)!;

    gizmoPolicy.kit!.onDragStart!();
    gizmoPolicy.kit!.onPreview!(startWorld);

    expect(matricesClose(rep.matrix.toArray() as number[], preDragLocal.toArray() as number[])).toBe(true);
  });

  it("applies a moved preview as one world delta instead of double-applying the prototype transform", () => {
    const { viewer, rep } = setupPrototypeDrag();
    const originalSelectedNode = viewer.selectedNode;
    const startWorld = gizmoWorldMatrix(viewer)!;
    const parentStartWorld = rep.parent!.matrixWorld.clone();
    const nodeStartWorld = rep.matrixWorld.clone();

    gizmoPolicy.kit!.onDragStart!();
    const movedWorld = new THREE.Matrix4().makeTranslation(1, 0, 0).multiply(startWorld);
    gizmoPolicy.kit!.onPreview!(movedWorld);

    const expected = new THREE.Matrix4()
      .copy(movedWorld)
      .multiply(startWorld.clone().invert())
      .multiply(nodeStartWorld)
      .premultiply(parentStartWorld.clone().invert());
    expect(matricesClose(rep.matrix.toArray() as number[], expected.toArray() as number[])).toBe(true);
    expect(viewer.selectedNode).toBe(originalSelectedNode);
  });
});

describe("multi-selection boundary", () => {
  afterEach(() => {
    stage.selectedPath = "/Scene/Prim";
    stage.selectedPaths = [];
    stage.details = null;
    stage.fetchPrimDetails.mockReset();
    stage.fetchPrimDetails.mockResolvedValue(null);
    stage.setAttributeValuesBatch.mockReset();
    stage.setAttributeValuesBatch.mockResolvedValue(null);
    gizmoPolicy.error = null;
  });

  it("keeps single-prim commits on setAttributeValues when selectedPaths is empty", async () => {
    const viewer = makeViewer(new THREE.Object3D());
    stage.details = detailsAt(5);
    initGizmo(viewer, () => "translate");
    gizmoPolicy.kit!.onDragStart!();

    await commit(5, 8);

    expect(stage.setAttributeValues).toHaveBeenCalledTimes(1);
    expect(stage.setAttributeValuesBatch).not.toHaveBeenCalled();
  });

  it("keeps authorLocalTransform on setAttributeValues and never calls the batch command", async () => {
    await authorLocalTransform(detailsAt(0), "translate", translateArray(3));

    expect(stage.setAttributeValues).toHaveBeenCalledTimes(1);
    expect(stage.setAttributeValuesBatch).not.toHaveBeenCalled();
  });

  it("commits a multi selection as one set_attribute_values_batch call", async () => {
    const group = new THREE.Group();
    const nodeA = new THREE.Object3D();
    nodeA.name = "/A";
    nodeA.matrixAutoUpdate = false;
    nodeA.matrix.makeTranslation(0, 0, 0);
    nodeA.updateMatrixWorld(true);
    const nodeB = new THREE.Object3D();
    nodeB.name = "/B";
    nodeB.matrixAutoUpdate = false;
    nodeB.matrix.makeTranslation(10, 0, 0);
    nodeB.updateMatrixWorld(true);
    group.add(nodeA, nodeB);
    group.updateMatrixWorld(true);
    const viewer = makeViewer(nodeA);
    viewer.loadedGroup = group;
    const detA = { ...detailsAt(0), path: "/A" };
    const detB = { ...detailsAt(10), path: "/B" };
    stage.selectedPath = "/A";
    stage.selectedPaths = ["/A", "/B"];
    stage.details = detA;
    stage.fetchPrimDetails.mockImplementation(async (path: string) =>
      path === "/A" ? detA : path === "/B" ? detB : null,
    );
    initGizmo(viewer, () => "translate");

    gizmoPolicy.kit!.onDragStart!();
    await commit(0, 5);

    expect(gizmoPolicy.error).toBeNull();
    expect(stage.setAttributeValues).not.toHaveBeenCalled();
    expect(stage.setAttributeValuesBatch).toHaveBeenCalledTimes(1);
    expect(stage.setAttributeValuesBatch).toHaveBeenCalledWith(
      [
        {
          path: "/A",
          writes: [{ name: "xformOp:translate", value: { type: "double3", data: [5, 0, 0] }, time: null }],
          clear_names: [],
        },
        {
          path: "/B",
          writes: [{ name: "xformOp:translate", value: { type: "double3", data: [15, 0, 0] }, time: null }],
          clear_names: [],
        },
      ],
      1,
    );
  });
});

describe("multi drag with unresolved targets", () => {
  afterEach(() => {
    stage.selectedPaths = [];
    stage.selectedPath = "/Scene/Prim";
    stage.details = null;
    stage.setAttributeValues.mockClear();
    stage.setAttributeValuesBatch.mockClear();
    gizmoPolicy.error = null;
  });

  function namedNode(name: string, x: number): THREE.Object3D {
    const node = new THREE.Object3D();
    node.name = name;
    node.matrixAutoUpdate = false;
    node.matrix.makeTranslation(x, 0, 0);
    node.updateMatrixWorld(true);
    return node;
  }

  it("skips the drag with zero writes and zero preview when a selected target is unresolved", async () => {
    const group = new THREE.Group();
    const nodePrimary = namedNode("/Scene/Prim", 0);
    const nodeOther = namedNode("/Scene/Other", 10);
    group.add(nodePrimary, nodeOther);
    group.updateMatrixWorld(true);
    const viewer = makeViewer(nodePrimary);
    viewer.loadedGroup = group;
    stage.selectedPath = "/Scene/Prim";
    stage.selectedPaths = ["/Scene/Prim", "/Scene/Other", "/Missing"];
    stage.details = detailsAt(0);
    initGizmo(viewer, () => "translate");
    frameSyncGizmo(viewer);

    const initialMatrix = nodePrimary.matrix.toArray();
    gizmoPolicy.kit!.onDragStart!();
    gizmoPolicy.kit!.onPreview!(new THREE.Matrix4().makeTranslation(3, 0, 0));
    await (gizmoPolicy.kit!.onCommit!({
      startWorld: translateMatrix(0),
      endWorld: translateMatrix(5),
    }) as unknown as Promise<void>);
    await Promise.resolve();

    expect(stage.setAttributeValues).not.toHaveBeenCalled();
    expect(stage.setAttributeValuesBatch).not.toHaveBeenCalled();
    expect(matricesClose(nodePrimary.matrix.toArray() as number[], initialMatrix)).toBe(true);
  });

  it("previews every resolved multi target when all selected paths resolve", async () => {
    const group = new THREE.Group();
    const nodePrimary = namedNode("/Scene/Prim", 0);
    const nodeOther = namedNode("/Scene/Other", 10);
    group.add(nodePrimary, nodeOther);
    group.updateMatrixWorld(true);
    const viewer = makeViewer(nodePrimary);
    viewer.loadedGroup = group;
    stage.selectedPath = "/Scene/Prim";
    stage.selectedPaths = ["/Scene/Prim", "/Scene/Other"];
    stage.details = detailsAt(0);
    initGizmo(viewer, () => "translate");

    gizmoPolicy.kit!.onDragStart!();
    gizmoPolicy.kit!.onPreview!(new THREE.Matrix4().makeTranslation(3, 0, 0));

    expect(nodePrimary.matrix.elements[12]).toBeCloseTo(3, 6);
    expect(nodeOther.matrix.elements[12]).toBeCloseTo(13, 6);
    expect(stage.setAttributeValues).not.toHaveBeenCalled();
  });
});

describe("keyframe default preservation", () => {
  const mockedGetPrimDetails = vi.mocked(getPrimDetails);

  beforeEach(() => {
    mockedGetPrimDetails.mockClear();
  });

  afterEach(() => {
    gizmoPolicy.timing = "auto";
    renderState.hasAnimated = false;
    renderState.time = null;
    gizmoPolicy.error = null;
    mockedGetPrimDetails.mockClear();
  });

  function defaultDetailsAt(path: string, x: number): PrimDetails {
    return { ...detailsAt(x), path };
  }

  it("prepends the default transform value when keying at the frame", async () => {
    renderState.hasAnimated = false;
    renderState.time = 15;
    gizmoPolicy.timing = "playhead";
    mockedGetPrimDetails.mockResolvedValueOnce(defaultDetailsAt("/Scene/Prim", 1));

    await expect(authorLocalTransform(detailsAt(0), "translate", translateArray(8))).resolves.toBeNull();

    expect(mockedGetPrimDetails).toHaveBeenCalledTimes(1);
    expect(mockedGetPrimDetails).toHaveBeenCalledWith(1, "/Scene/Prim", null);
    expect(stage.setAttributeValues).toHaveBeenCalledTimes(1);
    const writes = stage.setAttributeValues.mock.calls[0][0] as Array<{
      name: string;
      value: { type: string; data: unknown };
      time: number | null;
    }>;
    expect(writes.filter((w) => w.name === "xformOp:translate")).toEqual([
      { name: "xformOp:translate", value: { type: "double3", data: [1, 0, 0] }, time: null },
      { name: "xformOp:translate", value: { type: "double3", data: [8, 0, 0] }, time: 15 },
    ]);
  });

  it("keeps xformOpOrder at the default time when keying a new op", async () => {
    renderState.hasAnimated = false;
    renderState.time = 15;
    gizmoPolicy.timing = "playhead";
    mockedGetPrimDetails.mockResolvedValueOnce(defaultDetailsAt("/Scene/Prim", 1));
    const details = {
      ...detailsAt(0),
      attributes: [],
      local_transform: [...IDENTITY],
      world_transform: [...IDENTITY],
    };

    await expect(authorLocalTransform(details, "translate", translateArray(8))).resolves.toBeNull();

    const writes = stage.setAttributeValues.mock.calls[0][0] as Array<{
      name: string;
      time: number | null;
    }>;
    expect(writes.filter((w) => w.name === "xformOp:translate").map((w) => w.time)).toEqual([null, 15]);
    expect(writes.find((w) => w.name === "xformOpOrder")?.time).toBeNull();
  });

  it("refuses to author when default details cannot be read", async () => {
    renderState.hasAnimated = false;
    renderState.time = 15;
    gizmoPolicy.timing = "playhead";
    mockedGetPrimDetails.mockRejectedValueOnce(new Error("network"));
    stage.setAttributeValues.mockClear();

    await expect(authorLocalTransform(detailsAt(0), "translate", translateArray(8))).resolves.toBe(
      "could not read default transform values before authoring keyframe",
    );
    expect(stage.setAttributeValues).not.toHaveBeenCalled();
  });

  it("skips the default fetch when authoring at the default time", async () => {
    renderState.hasAnimated = true;
    renderState.time = 15;
    gizmoPolicy.timing = "default";
    stage.setAttributeValues.mockClear();

    await expect(authorLocalTransform(detailsAt(0), "translate", translateArray(8))).resolves.toBeNull();

    expect(mockedGetPrimDetails).not.toHaveBeenCalled();
    const writes = stage.setAttributeValues.mock.calls[0][0] as Array<{
      name: string;
      time: number | null;
    }>;
    expect(writes.find((w) => w.name === "xformOp:translate")?.time).toBeNull();
  });

  it("authors an outer base offset on an animated drag commit without reading defaults", async () => {
    renderState.hasAnimated = true;
    renderState.time = 15;
    gizmoPolicy.timing = "auto";
    const viewer = makeViewer(new THREE.Object3D());
    stage.details = detailsAt(5);
    initGizmo(viewer, () => "translate");
    gizmoPolicy.kit!.onDragStart!();
    stage.setAttributeValues.mockClear();

    await commit(5, 8);

    expect(gizmoPolicy.error).toBeNull();
    expect(mockedGetPrimDetails).not.toHaveBeenCalled();
    expect(stage.setAttributeValues).toHaveBeenCalledTimes(1);
    expect(gizmoPolicy.kit!.controls.enabled).toBe(true);
  });

  it("refuses a multi drag commit when default details cannot be read", async () => {
    renderState.hasAnimated = true;
    renderState.time = 15;
    gizmoPolicy.timing = "auto";
    mockedGetPrimDetails.mockRejectedValueOnce(new Error("network"));
    const group = new THREE.Group();
    const nodeA = new THREE.Object3D();
    nodeA.name = "/A";
    nodeA.matrixAutoUpdate = false;
    nodeA.matrix.makeTranslation(0, 0, 0);
    nodeA.updateMatrixWorld(true);
    const nodeB = new THREE.Object3D();
    nodeB.name = "/B";
    nodeB.matrixAutoUpdate = false;
    nodeB.matrix.makeTranslation(10, 0, 0);
    nodeB.updateMatrixWorld(true);
    group.add(nodeA, nodeB);
    group.updateMatrixWorld(true);
    const viewer = makeViewer(nodeA);
    viewer.loadedGroup = group;
    const detA = { ...detailsAt(0), path: "/A" };
    const detB = { ...detailsAt(10), path: "/B" };
    stage.selectedPath = "/A";
    stage.selectedPaths = ["/A", "/B"];
    stage.details = detA;
    stage.fetchPrimDetails.mockImplementation(async (path: string) =>
      path === "/A" ? detA : path === "/B" ? detB : null,
    );
    initGizmo(viewer, () => "translate");
    gizmoPolicy.kit!.onDragStart!();
    stage.setAttributeValuesBatch.mockClear();

    await commit(0, 5);

    expect(gizmoPolicy.error).toBe("could not read default transform values before authoring keyframe");
    expect(stage.setAttributeValuesBatch).not.toHaveBeenCalled();
  });
});

describe("multi gizmo no-op commit guard", () => {
  const mockedGetPrimDetails = vi.mocked(getPrimDetails);

  afterEach(() => {
    renderState.hasAnimated = false;
    renderState.time = null;
    gizmoPolicy.timing = "auto";
    gizmoPolicy.error = null;
    stage.selectedPaths = [];
    stage.selectedPath = "/Scene/Prim";
    stage.details = null;
    stage.fetchPrimDetails.mockReset();
    stage.fetchPrimDetails.mockResolvedValue(null);
    stage.setAttributeValues.mockReset();
    stage.setAttributeValues.mockResolvedValue(null);
    stage.setAttributeValuesBatch.mockReset();
    stage.setAttributeValuesBatch.mockResolvedValue(null);
    mockedGetPrimDetails.mockClear();
  });

  function setupTwoPrims(xA = 0, xB = 10) {
    const group = new THREE.Group();
    const nodeA = new THREE.Object3D();
    nodeA.name = "/A";
    nodeA.matrixAutoUpdate = false;
    nodeA.matrix.makeTranslation(xA, 0, 0);
    nodeA.updateMatrixWorld(true);
    const nodeB = new THREE.Object3D();
    nodeB.name = "/B";
    nodeB.matrixAutoUpdate = false;
    nodeB.matrix.makeTranslation(xB, 0, 0);
    nodeB.updateMatrixWorld(true);
    group.add(nodeA, nodeB);
    group.updateMatrixWorld(true);
    const viewer = makeViewer(nodeA);
    viewer.loadedGroup = group;
    const detA = { ...detailsAt(xA), path: "/A" };
    const detB = { ...detailsAt(xB), path: "/B" };
    stage.selectedPath = "/A";
    stage.selectedPaths = ["/A", "/B"];
    stage.details = detA;
    stage.fetchPrimDetails.mockImplementation(async (path: string) =>
      path === "/A" ? detA : path === "/B" ? detB : null,
    );
    stage.setAttributeValuesBatch.mockReset();
    stage.setAttributeValuesBatch.mockResolvedValue(null);
    stage.setAttributeValues.mockReset();
    stage.setAttributeValues.mockResolvedValue(null);
    initGizmo(viewer, () => "translate");
    return { nodeA, nodeB };
  }

  it("authors both prims as one batch on a moved multi drag", async () => {
    setupTwoPrims();
    gizmoPolicy.kit!.onDragStart!();

    await commit(0, 3);
    await vi.waitFor(
      () => {
        expect(stage.setAttributeValuesBatch).toHaveBeenCalledTimes(1);
      },
      { timeout: 1000, interval: 5 },
    );

    expect(stage.setAttributeValuesBatch.mock.calls[0][0]).toHaveLength(2);
    expect(stage.setAttributeValues).not.toHaveBeenCalled();
    expect(gizmoPolicy.kit!.controls.enabled).toBe(true);
  });

  it("static stage zero-move multi release authors nothing and restores preview/camera controls", async () => {
    const { nodeA, nodeB } = setupTwoPrims();
    const beforeA = nodeA.matrix.toArray();
    const beforeB = nodeB.matrix.toArray();
    gizmoPolicy.kit!.onDragStart!();
    stage.setAttributeValuesBatch.mockClear();
    stage.setAttributeValues.mockClear();

    await commit(0, 0);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(stage.setAttributeValuesBatch).not.toHaveBeenCalled();
    expect(stage.setAttributeValues).not.toHaveBeenCalled();
    const afterA = nodeA.matrix.toArray();
    const afterB = nodeB.matrix.toArray();
    for (let i = 0; i < 16; i++) {
      expect(afterA[i]).toBeCloseTo(beforeA[i], 6);
      expect(afterB[i]).toBeCloseTo(beforeB[i], 6);
    }
    expect(gizmoPolicy.kit!.controls.enabled).toBe(true);
    expect(gizmoPolicy.error).toBeNull();
  });

  it('animated stage timing="default" zero-move release never overwrites authored defaults', async () => {
    renderState.hasAnimated = true;
    renderState.time = 15;
    gizmoPolicy.timing = "default";
    // Evaluated pose is [10,0,0] while the authored default is [0,0,0].
    const { nodeA, nodeB } = setupTwoPrims(10, 10);
    const beforeA = nodeA.matrix.toArray();
    const beforeB = nodeB.matrix.toArray();
    gizmoPolicy.kit!.onDragStart!();
    stage.setAttributeValuesBatch.mockClear();
    stage.setAttributeValues.mockClear();

    await commit(0, 0);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(stage.setAttributeValuesBatch).not.toHaveBeenCalled();
    expect(stage.setAttributeValues).not.toHaveBeenCalled();
    const afterA = nodeA.matrix.toArray();
    const afterB = nodeB.matrix.toArray();
    for (let i = 0; i < 16; i++) {
      expect(afterA[i]).toBeCloseTo(beforeA[i], 6);
      expect(afterB[i]).toBeCloseTo(beforeB[i], 6);
    }
    expect(gizmoPolicy.kit!.controls.enabled).toBe(true);
    expect(mockedGetPrimDetails).not.toHaveBeenCalled();
  });
});

function toggleSnap(): void {
  const fn = (gizmoCommitNs as unknown as { toggleGizmoSnap?: () => void }).toggleGizmoSnap;
  if (typeof fn !== "function") throw new TypeError("toggleGizmoSnap is not a function");
  fn();
}

describe("toggleGizmoSnap", () => {
  let prevKit: typeof gizmoPolicy.kit = null;
  let prevTranslate = 0;
  let prevRotate = 0;
  let prevScale = 0;

  beforeEach(() => {
    prevKit = gizmoPolicy.kit;
    prevTranslate = gizmoPolicy.translateSnap;
    prevRotate = gizmoPolicy.rotateSnapDeg;
    prevScale = gizmoPolicy.scaleSnap;
    gizmoPolicy.kit = null;
    gizmoPolicy.snapEnabled = false;
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  });

  afterEach(() => {
    gizmoPolicy.kit = prevKit;
    gizmoPolicy.snapEnabled = false;
    gizmoPolicy.translateSnap = prevTranslate;
    gizmoPolicy.rotateSnapDeg = prevRotate;
    gizmoPolicy.scaleSnap = prevScale;
    vi.unstubAllGlobals();
  });

  it("flips snapEnabled on and off while keeping pinned snap increments", () => {
    toggleSnap();
    expect(gizmoPolicy.snapEnabled).toBe(true);
    expect(gizmoPolicy.translateSnap).toBe(10);
    expect(gizmoPolicy.rotateSnapDeg).toBe(10);
    expect(gizmoPolicy.scaleSnap).toBe(0.1);
    toggleSnap();
    expect(gizmoPolicy.snapEnabled).toBe(false);
  });

  it("applies non-zero snap increments to the kit when enabled", () => {
    const kit = { applySettings: vi.fn() } as unknown as NonNullable<typeof gizmoPolicy.kit>;
    gizmoPolicy.kit = kit;
    toggleSnap();
    expect(kit.applySettings).toHaveBeenCalledTimes(1);
    expect(kit.applySettings).toHaveBeenCalledWith({
      space: gizmoPolicy.space,
      translationSnap: 10,
      rotationSnap: (10 * Math.PI) / 180,
      scaleSnap: 0.1,
    });
  });
});

describe("gizmo prototype and mid-drag commit edge cases", () => {
  const PROTOTYPE_PATH = "/Inst/Pawn";
  const prototypeCtx = {
    instancerPath: "/Inst",
    prototypePath: PROTOTYPE_PATH,
    prototypeTreePath: PROTOTYPE_PATH,
    protoIndex: 0,
    instanceCount: 8,
  };

  afterEach(() => {
    setGizmoPrototypeContext(null, null);
    vi.restoreAllMocks();
    stage.selectedPaths = [];
    stage.selectedPath = "/Scene/Prim";
    stage.details = null;
    stage.refreshSelectedDetails.mockReset();
    stage.refreshSelectedDetails.mockResolvedValue(undefined);
    stage.setAttributeValues.mockReset();
    stage.setAttributeValues.mockResolvedValue(null);
    stage.refreshAfterEdit.mockReset();
    stage.refreshAfterEdit.mockResolvedValue(undefined);
    gizmoPolicy.error = null;
  });

  function expectMatrixClose(actual: THREE.Matrix4, expected: THREE.Matrix4): void {
    const a = actual.toArray();
    const e = expected.toArray();
    for (let i = 0; i < 16; i++) {
      expect(a[i]).toBeCloseTo(e[i], 5);
    }
  }

  function writtenTranslate(writes: { name: string; value: { data: number[] } }[]): THREE.Matrix4 {
    const write = writes.find((w) => w.name === "xformOp:translate");
    expect(write).toBeDefined();
    const data = write!.value.data;
    return new THREE.Matrix4().makeTranslation(data[0], data[1], data[2]);
  }

  // Mirrors real sceneBuilder layout: wrapper rep under instancer Group, rep local matrix identity,
  // prototype local L folded into per-instance matrices (instMatrix_k = L * mOffset).
  function setupLivePrototypeFixture() {
    const group = new THREE.Group();
    group.position.set(5, 1, -3);
    const instancer = new THREE.Group();
    instancer.name = "/Inst";
    instancer.position.set(10, 2, 3);
    instancer.rotation.z = Math.PI / 2;
    instancer.updateMatrix();
    const rep = new THREE.Group();
    rep.name = "/Inst/__proto_0";
    instancer.add(rep);
    group.add(instancer);
    group.updateMatrixWorld(true);
    const viewer = makeViewer(rep);
    viewer.loadedGroup = group;

    const local = new THREE.Matrix4().makeTranslation(0, 0, -2);
    const mOffset = new THREE.Matrix4().makeTranslation(0.7, 0.3, -0.4);
    const world0 = instancer.matrix.clone().multiply(local);
    const details0 = detailsAt(0);
    details0.path = PROTOTYPE_PATH;
    details0.local_transform = local.toArray();
    details0.world_transform = world0.toArray();
    details0.attributes[1] = {
      ...details0.attributes[1],
      value: { type: "vec3d", data: [0, 0, -2] },
    };
    stage.selectedPath = PROTOTYPE_PATH;
    stage.selectedPaths = [PROTOTYPE_PATH];
    stage.details = details0;
    setGizmoPrototypeContext(PROTOTYPE_PATH, prototypeCtx);
    initGizmo(viewer, () => "translate");
    return { viewer, group, instancer, rep, local, mOffset, details0 };
  }

  it("detaches instead of single-attaching when the primary prototype is in a multi selection", () => {
    const group = new THREE.Group();
    const rep = new THREE.Group();
    rep.name = "/Inst/__proto_0";
    const other = new THREE.Object3D();
    other.name = "/Scene/Other";
    group.add(rep, other);
    group.updateMatrixWorld(true);
    const viewer = makeViewer(rep);
    viewer.loadedGroup = group;
    stage.selectedPath = PROTOTYPE_PATH;
    stage.selectedPaths = [PROTOTYPE_PATH, "/Scene/Other"];
    const d = detailsAt(0);
    d.path = PROTOTYPE_PATH;
    stage.details = d;
    setGizmoPrototypeContext(PROTOTYPE_PATH, prototypeCtx);
    initGizmo(viewer, () => "translate");
    const kit = gizmoPolicy.kit!;
    const attachSpy = vi.spyOn(kit, "attach");
    const detachSpy = vi.spyOn(kit, "detach");

    attachSpy.mockClear();
    detachSpy.mockClear();
    frameSyncGizmo(viewer);
    expect(attachSpy).not.toHaveBeenCalled();
    expect(detachSpy).toHaveBeenCalled();

    attachSpy.mockClear();
    detachSpy.mockClear();
    syncGizmoAnchor(viewer, "translate");
    expect(attachSpy).not.toHaveBeenCalled();
    expect(detachSpy).toHaveBeenCalled();
  });

  it("detaches instead of single-attaching when a multi selection resolves fewer than two targets", () => {
    const group = new THREE.Group();
    const nodePrimary = new THREE.Object3D();
    nodePrimary.name = "/Scene/Prim";
    group.add(nodePrimary);
    group.updateMatrixWorld(true);
    const viewer = makeViewer(nodePrimary);
    viewer.loadedGroup = group;
    stage.selectedPath = "/Scene/Prim";
    stage.selectedPaths = ["/Scene/Prim", "/Inst/Black/PawnChild"];
    stage.details = detailsAt(0);
    initGizmo(viewer, () => "translate");
    const kit = gizmoPolicy.kit!;
    const attachSpy = vi.spyOn(kit, "attach");
    const detachSpy = vi.spyOn(kit, "detach");

    attachSpy.mockClear();
    detachSpy.mockClear();
    frameSyncGizmo(viewer);
    expect(attachSpy).not.toHaveBeenCalled();
    expect(detachSpy).toHaveBeenCalled();

    attachSpy.mockClear();
    detachSpy.mockClear();
    syncGizmoAnchor(viewer, "translate");
    expect(attachSpy).not.toHaveBeenCalled();
    expect(detachSpy).toHaveBeenCalled();
  });

  it("commits a drifted prototype drag where it previewed on instances", async () => {
    const { viewer, group, instancer, rep, local, mOffset, details0 } = setupLivePrototypeFixture();
    // Simulate playback moving the instancer in the live Three scene while details stay suppressed at world0.
    instancer.position.x += 0.4;
    instancer.position.y += 1.2;
    instancer.updateMatrix();
    group.updateMatrixWorld(true);
    const livePrototypeScene = group.matrixWorld.clone().multiply(instancer.matrix).multiply(local);
    expect(
      matricesClose(
        gizmoWorldMatrix(viewer)!.toArray() as number[],
        livePrototypeScene.toArray() as number[],
      ),
    ).toBe(false);

    gizmoPolicy.kit!.onDragStart!();
    const startWorld = gizmoWorldMatrix(viewer)!.clone();

    const endWorld = new THREE.Matrix4().makeTranslation(1.5, 0.5, -0.25).multiply(startWorld);
    gizmoPolicy.kit!.onPreview!(endWorld);
    const previewedRepWorld = new THREE.Matrix4().multiplyMatrices(rep.parent!.matrixWorld, rep.matrix);
    const previewedInstanceWorld = previewedRepWorld.multiply(local.clone().multiply(mOffset));

    // Commit refresh loads fresh un-edited USD world at the paused playhead (local op L unchanged).
    const freshWorldUSD = instancer.matrix.clone().multiply(local);
    stage.details = { ...details0, world_transform: freshWorldUSD.toArray() };

    await (gizmoPolicy.kit!.onCommit!({ startWorld, endWorld }) as unknown as Promise<void>);

    expect(gizmoPolicy.error).toBeNull();
    expect(stage.setAttributeValues).toHaveBeenCalledTimes(1);
    const writes = stage.setAttributeValues.mock.calls[0][0] as {
      name: string;
      value: { data: number[] };
    }[];
    const localTarget = writtenTranslate(writes);
    const localFresh = new THREE.Matrix4().fromArray(details0.local_transform!);
    const parentSceneFresh = group.matrixWorld
      .clone()
      .multiply(freshWorldUSD)
      .multiply(localFresh.clone().invert());
    const committedInstanceWorld = parentSceneFresh.multiply(localTarget).multiply(mOffset);
    expectMatrixClose(committedInstanceWorld, previewedInstanceWorld);
  });

  it("keeps the static prototype commit target identical to the standard local delta", async () => {
    const group = new THREE.Group();
    group.position.set(5, 1, -3);
    const rep = new THREE.Group();
    rep.name = "/Inst/__proto_0";
    group.add(rep);
    group.updateMatrixWorld(true);
    const viewer = makeViewer(rep);
    viewer.loadedGroup = group;

    const local = new THREE.Matrix4().makeTranslation(0, 0, -2);
    const parent0 = new THREE.Matrix4().makeRotationZ(Math.PI / 2).setPosition(10, 2, 3);
    const world0 = parent0.clone().multiply(local);
    const details0 = detailsAt(0);
    details0.path = PROTOTYPE_PATH;
    details0.local_transform = local.toArray();
    details0.world_transform = world0.toArray();
    details0.attributes[1] = {
      ...details0.attributes[1],
      value: { type: "vec3d", data: [0, 0, -2] },
    };
    stage.selectedPath = PROTOTYPE_PATH;
    stage.selectedPaths = [PROTOTYPE_PATH];
    stage.details = details0;
    setGizmoPrototypeContext(PROTOTYPE_PATH, prototypeCtx);
    initGizmo(viewer, () => "translate");

    gizmoPolicy.kit!.onDragStart!();
    const startWorld = gizmoWorldMatrix(viewer)!.clone();
    const endWorld = new THREE.Matrix4().makeTranslation(0.75, -0.5, 0.25).multiply(startWorld);
    await (gizmoPolicy.kit!.onCommit!({ startWorld, endWorld }) as unknown as Promise<void>);

    expect(gizmoPolicy.error).toBeNull();
    expect(stage.setAttributeValues).toHaveBeenCalledTimes(1);
    const writes = stage.setAttributeValues.mock.calls[0][0] as {
      name: string;
      value: { data: number[] };
    }[];
    const localTarget = writtenTranslate(writes);
    const standardTarget = local.clone().multiply(startWorld.clone().invert()).multiply(endWorld);
    expectMatrixClose(localTarget, standardTarget);
  });

  it("restores the previewed node matrix with zero writes when a single drag turns multi", async () => {
    const group = new THREE.Group();
    const node = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    node.name = "/Scene/Prim";
    node.position.set(1, 2, 3);
    node.updateMatrix();
    group.add(node);
    group.updateMatrixWorld(true);
    const viewer = makeViewer(node);
    viewer.loadedGroup = group;
    stage.selectedPath = "/Scene/Prim";
    stage.selectedPaths = ["/Scene/Prim"];
    stage.details = detailsAt(1);
    initGizmo(viewer, () => "translate");

    const initialMatrix = node.matrix.clone();
    const initialWorld = node.matrixWorld.clone();
    gizmoPolicy.kit!.onDragStart!();
    gizmoPolicy.kit!.onPreview!(new THREE.Matrix4().makeTranslation(8, 0, 0));
    expect(matricesClose(node.matrix.toArray() as number[], initialMatrix.toArray() as number[])).toBe(false);

    stage.selectedPaths = ["/Scene/Prim", "/Scene/Other"];
    await (gizmoPolicy.kit!.onCommit!({
      startWorld: initialWorld,
      endWorld: new THREE.Matrix4().makeTranslation(8, 0, 0),
    }) as unknown as Promise<void>);

    expect(stage.setAttributeValues).not.toHaveBeenCalled();
    expect(stage.setAttributeValuesBatch).not.toHaveBeenCalled();
    expect(matricesClose(node.matrix.toArray() as number[], initialMatrix.toArray() as number[])).toBe(true);
    expect(gizmoPolicy.error).toBe("multi drag skipped — one or more selected prims are not rendered");
    expect(gizmoPolicy.kit!.controls.enabled).toBe(true);
  });

  it("authors no write on a zero-move prototype click after playback drift", async () => {
    const { viewer, group, instancer, details0, local } = setupLivePrototypeFixture();
    instancer.position.x += 0.6;
    instancer.position.y -= 0.8;
    instancer.updateMatrix();
    group.updateMatrixWorld(true);

    gizmoPolicy.kit!.onDragStart!();
    const startWorld = gizmoWorldMatrix(viewer)!.clone();
    const freshWorldUSD = instancer.matrix.clone().multiply(local);
    stage.details = { ...details0, world_transform: freshWorldUSD.toArray() };
    await (gizmoPolicy.kit!.onCommit!({
      startWorld,
      endWorld: startWorld.clone(),
    }) as unknown as Promise<void>);

    expect(gizmoPolicy.error).toBeNull();
    expect(stage.setAttributeValues).not.toHaveBeenCalled();
    expect(stage.setAttributeValuesBatch).not.toHaveBeenCalled();
  });

  it("refuses a mid-drag switch from one prototype to another with zero writes", async () => {
    const PROTO_A = "/InstA/Pawn";
    const PROTO_B = "/InstB/Pawn";
    const ctxA = {
      instancerPath: "/InstA",
      prototypePath: PROTO_A,
      prototypeTreePath: PROTO_A,
      protoIndex: 0,
      instanceCount: 8,
    };
    const ctxB = {
      instancerPath: "/InstB",
      prototypePath: PROTO_B,
      prototypeTreePath: PROTO_B,
      protoIndex: 0,
      instanceCount: 8,
    };
    const group = new THREE.Group();
    group.position.set(1, 2, 3);
    const repA = new THREE.Group();
    repA.name = "/InstA/__proto_0";
    const repB = new THREE.Group();
    repB.name = "/InstB/__proto_0";
    group.add(repA, repB);
    group.updateMatrixWorld(true);
    const viewer = makeViewer(repA);
    viewer.loadedGroup = group;

    const worldA = new THREE.Matrix4().makeTranslation(0, 0, -2);
    const detailsA = detailsAt(0);
    detailsA.path = PROTO_A;
    detailsA.local_transform = worldA.toArray();
    detailsA.world_transform = worldA.toArray();
    detailsA.attributes[1] = {
      ...detailsA.attributes[1],
      value: { type: "vec3d", data: [0, 0, -2] },
    };
    const worldB = new THREE.Matrix4().makeTranslation(5, 3, -1);
    const detailsB = detailsAt(0);
    detailsB.path = PROTO_B;
    detailsB.local_transform = worldB.toArray();
    detailsB.world_transform = worldB.toArray();
    detailsB.attributes[1] = {
      ...detailsB.attributes[1],
      value: { type: "vec3d", data: [5, 3, -1] },
    };
    stage.selectedPath = PROTO_A;
    stage.selectedPaths = [PROTO_A];
    stage.details = detailsA;
    setGizmoPrototypeContext(PROTO_A, ctxA);
    initGizmo(viewer, () => "translate");

    gizmoPolicy.kit!.onDragStart!();
    const startWorld = gizmoWorldMatrix(viewer)!.clone();

    stage.selectedPath = PROTO_B;
    stage.selectedPaths = [PROTO_B];
    stage.details = detailsB;
    setGizmoPrototypeContext(PROTO_B, ctxB);
    const endWorld = new THREE.Matrix4().makeTranslation(2, 1, -1).multiply(startWorld);
    await (gizmoPolicy.kit!.onCommit!({ startWorld, endWorld }) as unknown as Promise<void>);

    expect(gizmoPolicy.error).toBe("selection changed during the drag; edit not applied");
    expect(stage.setAttributeValues).not.toHaveBeenCalled();
    expect(stage.setAttributeValuesBatch).not.toHaveBeenCalled();
  });

  it("refuses a mid-drag switch from a regular prim to a prototype with zero writes", async () => {
    const PROTO_B = "/InstB/Pawn";
    const ctxB = {
      instancerPath: "/InstB",
      prototypePath: PROTO_B,
      prototypeTreePath: PROTO_B,
      protoIndex: 0,
      instanceCount: 8,
    };
    const group = new THREE.Group();
    group.position.set(1, 2, 3);
    const nodeA = new THREE.Object3D();
    nodeA.name = "/Scene/Prim";
    const repB = new THREE.Group();
    repB.name = "/InstB/__proto_0";
    group.add(nodeA, repB);
    group.updateMatrixWorld(true);
    const viewer = makeViewer(nodeA);
    viewer.loadedGroup = group;

    const worldB = new THREE.Matrix4().makeTranslation(5, 3, -1);
    const detailsB = detailsAt(0);
    detailsB.path = PROTO_B;
    detailsB.local_transform = worldB.toArray();
    detailsB.world_transform = worldB.toArray();
    detailsB.attributes[1] = {
      ...detailsB.attributes[1],
      value: { type: "vec3d", data: [5, 3, -1] },
    };
    stage.selectedPath = "/Scene/Prim";
    stage.selectedPaths = ["/Scene/Prim"];
    stage.details = detailsAt(1);
    setGizmoPrototypeContext(null, null);
    initGizmo(viewer, () => "translate");

    gizmoPolicy.kit!.onDragStart!();
    const startWorld = nodeA.matrixWorld.clone();

    stage.selectedPath = PROTO_B;
    stage.selectedPaths = [PROTO_B];
    stage.details = detailsB;
    setGizmoPrototypeContext(PROTO_B, ctxB);
    const endWorld = new THREE.Matrix4().makeTranslation(1, 0, 0).multiply(startWorld);
    await (gizmoPolicy.kit!.onCommit!({ startWorld, endWorld }) as unknown as Promise<void>);

    expect(gizmoPolicy.error).toBe("selection changed during the drag; edit not applied");
    expect(stage.setAttributeValues).not.toHaveBeenCalled();
    expect(stage.setAttributeValuesBatch).not.toHaveBeenCalled();
  });

  it("detaches instead of drawing an unlatchable multi gizmo when prototype primary leaves three paths", () => {
    const group = new THREE.Group();
    const rep = new THREE.Group();
    rep.name = "/Inst/__proto_0";
    const a = new THREE.Object3D();
    a.name = "/Scene/A";
    const b = new THREE.Object3D();
    b.name = "/Scene/B";
    group.add(rep, a, b);
    group.updateMatrixWorld(true);
    const viewer = makeViewer(rep);
    viewer.loadedGroup = group;
    stage.selectedPath = PROTOTYPE_PATH;
    stage.selectedPaths = [PROTOTYPE_PATH, "/Scene/A", "/Scene/B"];
    const d = detailsAt(0);
    d.path = PROTOTYPE_PATH;
    stage.details = d;
    setGizmoPrototypeContext(PROTOTYPE_PATH, prototypeCtx);
    initGizmo(viewer, () => "translate");
    const kit = gizmoPolicy.kit!;
    const attachSpy = vi.spyOn(kit, "attach");
    const detachSpy = vi.spyOn(kit, "detach");

    attachSpy.mockClear();
    detachSpy.mockClear();
    frameSyncGizmo(viewer);
    expect(attachSpy).not.toHaveBeenCalled();
    expect(detachSpy).toHaveBeenCalled();

    attachSpy.mockClear();
    detachSpy.mockClear();
    syncGizmoAnchor(viewer, "translate");
    expect(attachSpy).not.toHaveBeenCalled();
    expect(detachSpy).toHaveBeenCalled();
  });
});

describe("focusCameraOnGizmo", () => {
  afterEach(() => {
    disposeGizmo();
  });

  async function callFocus(): Promise<boolean> {
    const mod = (await import("./gizmoCommit.svelte.js")) as any;
    return mod.focusCameraOnGizmo();
  }

  function viewerWithSpy(node: THREE.Object3D | null = new THREE.Object3D()) {
    const viewer = makeViewer(node);
    const spy = vi.fn(() => true);
    (viewer as any).focusCameraOnPoint = spy;
    return { viewer, spy };
  }

  it("returns false without focusing when no gizmo kit is attached", async () => {
    const { viewer, spy } = viewerWithSpy();
    setGizmoPrototypeContext(null, null);
    initGizmo(viewer, () => "translate");
    disposeGizmo();
    expect(gizmoPolicy.kit).toBeNull();
    expect(await callFocus()).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  it("focuses toward attached gizmo anchor world position with 300ms duration", async () => {
    const { viewer, spy } = viewerWithSpy();
    setGizmoPrototypeContext(null, null);
    initGizmo(viewer, () => "translate");
    gizmoPolicy.kit!.attach(new THREE.Matrix4().makeTranslation(0, 0, 0), new THREE.Vector3(2.5, 1.25, -3));
    expect(await callFocus()).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    const call = spy.mock.calls[0] as unknown as [THREE.Vector3, number];
    expect(call[0].x).toBeCloseTo(2.5, 6);
    expect(call[0].y).toBeCloseTo(1.25, 6);
    expect(call[0].z).toBeCloseTo(-3, 6);
    expect(call[1]).toBe(300);
  });

  it("uses gizmo proxy position (multi pivot) rather than selected node origin", async () => {
    const node = new THREE.Object3D();
    node.position.set(9, 9, 9);
    node.updateMatrixWorld(true);
    const { viewer, spy } = viewerWithSpy(node);
    setGizmoPrototypeContext(null, null);
    initGizmo(viewer, () => "translate");
    const multiCenter = new THREE.Vector3(-4, 0.5, 2);
    gizmoPolicy.kit!.attach(new THREE.Matrix4().makeTranslation(9, 9, 9), multiCenter);
    expect(await callFocus()).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    const call = spy.mock.calls[0] as unknown as [THREE.Vector3, number];
    expect(call[0].x).toBeCloseTo(-4, 6);
    expect(call[0].y).toBeCloseTo(0.5, 6);
    expect(call[0].z).toBeCloseTo(2, 6);
    expect(call[0].x).not.toBeCloseTo(9, 1);
  });

  it("returns false without focusing while gizmo is being dragged", async () => {
    const { viewer, spy } = viewerWithSpy();
    setGizmoPrototypeContext(null, null);
    initGizmo(viewer, () => "translate");
    const kit = gizmoPolicy.kit!;
    kit.attach(new THREE.Matrix4().makeTranslation(0, 0, 0), new THREE.Vector3(1, 2, 3));
    kit.controls.dragging = true;
    try {
      expect(await callFocus()).toBe(false);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      kit.controls.dragging = false;
    }
  });

  it("returns false when gizmo is detached", async () => {
    const { viewer, spy } = viewerWithSpy();
    setGizmoPrototypeContext(null, null);
    initGizmo(viewer, () => "translate");
    const kit = gizmoPolicy.kit!;
    kit.attach(new THREE.Matrix4().makeTranslation(0, 0, 0), new THREE.Vector3(1, 2, 3));
    kit.detach();
    expect(await callFocus()).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("user-facing error chip and commit error clearing minors", () => {
  const ns = gizmoCommitNs as any;

  beforeEach(() => {
    gizmoPolicy.error = null;
    (gizmoPolicy as any).dismissedGateMessage = null;
    gizmoPolicy.timing = "auto";
    stage.selectedPath = "/Scene/Prim";
    stage.selectedPaths = [];
    stage.setAttributeValues.mockReset().mockResolvedValue(null);
    stage.setAttributeValuesBatch.mockReset().mockResolvedValue(null);
  });

  afterEach(() => {
    gizmoPolicy.error = null;
    (gizmoPolicy as any).dismissedGateMessage = null;
    gizmoPolicy.timing = "auto";
    stage.selectedPath = "/Scene/Prim";
    stage.selectedPaths = [];
    stage.details = null;
    stage.fetchPrimDetails.mockReset();
    stage.fetchPrimDetails.mockResolvedValue(null);
    renderState.hasAnimated = false;
    renderState.time = null;
  });

  function setupMultiPrims(xA = 0, xB = 10) {
    const group = new THREE.Group();
    const nodeA = new THREE.Object3D();
    nodeA.name = "/A";
    nodeA.matrixAutoUpdate = false;
    nodeA.matrix.makeTranslation(xA, 0, 0);
    nodeA.updateMatrixWorld(true);
    const nodeB = new THREE.Object3D();
    nodeB.name = "/B";
    nodeB.matrixAutoUpdate = false;
    nodeB.matrix.makeTranslation(xB, 0, 0);
    nodeB.updateMatrixWorld(true);
    group.add(nodeA, nodeB);
    group.updateMatrixWorld(true);
    const viewer = makeViewer(nodeA);
    viewer.loadedGroup = group;
    const detA = { ...detailsAt(xA), path: "/A" };
    const detB = { ...detailsAt(xB), path: "/B" };
    stage.selectedPath = "/A";
    stage.selectedPaths = ["/A", "/B"];
    stage.details = detA;
    stage.fetchPrimDetails.mockImplementation(async (path: string) =>
      path === "/A" ? detA : path === "/B" ? detB : null,
    );
    stage.setAttributeValuesBatch.mockReset();
    stage.setAttributeValuesBatch.mockResolvedValue(null);
    stage.setAttributeValues.mockReset();
    stage.setAttributeValues.mockResolvedValue(null);
    initGizmo(viewer, () => "translate");
    return { nodeA, nodeB };
  }

  it("clears stale error chip on single commit start and leaves it null on success", async () => {
    const viewer = makeViewer(new THREE.Object3D());
    stage.details = detailsAt(5);
    initGizmo(viewer, () => "translate");
    gizmoPolicy.kit!.onDragStart!();
    gizmoPolicy.error = "old refused error";

    await commit(5, 8);

    expect(gizmoPolicy.error).toBeNull();
    expect(stage.setAttributeValues).toHaveBeenCalledTimes(1);
  });

  it("clears stale error chip on multi commit start and leaves it null on success", async () => {
    setupMultiPrims();
    gizmoPolicy.error = "old multi error";
    gizmoPolicy.kit!.onDragStart!();

    await commit(0, 3);
    await vi.waitFor(
      () => {
        expect(stage.setAttributeValuesBatch).toHaveBeenCalledTimes(1);
      },
      { timeout: 1000, interval: 5 },
    );

    expect(gizmoPolicy.error).toBeNull();
  });

  it("dismissGizmoChip clears own error and hides matching gate message", async () => {
    stage.selectedPath = "/Scene/Prim";
    stage.details = { ...detailsAt(0), path: "/Scene/Prim", is_active: false };
    expect(gizmoCommitNs.getGizmoGate().message).toBe("prim is inactive; reactivate it before editing");
    gizmoPolicy.error = "own error";

    expect(ns.getGizmoMessage()).toBe("own error");
    ns.dismissGizmoChip();
    expect(gizmoPolicy.error).toBeNull();
    expect(ns.getGizmoMessage()).toBeNull();
  });

  it("getGizmoMessage shows a different gate reason even after previous gate message was dismissed", async () => {
    stage.selectedPath = "/Scene/Prim";
    stage.details = { ...detailsAt(0), path: "/Scene/Prim", is_active: false };
    gizmoPolicy.error = null;

    ns.dismissGizmoChip();
    stage.details = { ...detailsAt(0), path: "/Scene/Prim", is_active: true, is_instance_proxy: true };

    expect(ns.getGizmoMessage()).toBe(
      "inside a shared instance — transform the instance root or edit its prototype",
    );
  });

  it("getGizmoMessage returns normal gate message when nothing dismissed and no own error", async () => {
    stage.selectedPath = "/Scene/Prim";
    stage.details = { ...detailsAt(0), path: "/Scene/Prim", is_active: false };
    gizmoPolicy.error = null;
    (gizmoPolicy as any).dismissedGateMessage = null;

    expect(ns.getGizmoMessage()).toBe("prim is inactive; reactivate it before editing");
  });
});

describe("outer base offset on animated stages", () => {
  const PYRAMID_ORDER = ["xformOp:transform", "xformOp:transform:xform1", "xformOp:transform:xform2"];
  const PYRAMID_TRANSFORM = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -52, 1];
  const PYRAMID_X2 = [
    0.06966087492121589, -0.0036507717575346233, -0.9975640502598242, 0, -0.13008288401132428,
    0.9914216285750531, -0.012712107649239936, 0, 0.9890529843201056, 0.1306515451847543, 0.06858839514326774,
    0, 0, 0, 0, 1,
  ];
  const X1_30 = [
    0.5824776968678022, 0, -0.8128466845916152, 0, 0, 1, 0, 0, 0.8128466845916152, 0, 0.5824776968678022, 0,
    0, 0, 0, 1,
  ];
  const X1_60 = [
    -0.3522500479212335, 0, -0.9359059267573258, 0, 0, 1, 0, 0, 0.9359059267573258, 0, -0.3522500479212335, 0,
    0, 0, 0, 1,
  ];
  const mockedGetPrimDetails = vi.mocked(getPrimDetails);

  afterEach(() => {
    mockedGetPrimDetails.mockClear();
    renderState.hasAnimated = false;
    renderState.time = null;
    gizmoPolicy.timing = "auto";
    gizmoPolicy.error = null;
  });

  function matrixAttr(name: string, data: number[]): PrimDetails["attributes"][number] {
    return {
      name,
      type_name: "matrix4d",
      variability: "varying",
      authored: true,
      value: { type: "matrix4d", data },
    };
  }

  function pyramidDetails(x1: number[]): PrimDetails {
    const local = new THREE.Matrix4()
      .fromArray(PYRAMID_TRANSFORM)
      .multiply(new THREE.Matrix4().fromArray(x1))
      .multiply(new THREE.Matrix4().fromArray(PYRAMID_X2));
    return {
      ...detailsAt(0),
      attributes: [
        {
          name: "xformOpOrder",
          type_name: "token[]",
          variability: "uniform",
          authored: true,
          value: { type: "token_array", data: PYRAMID_ORDER },
        },
        matrixAttr("xformOp:transform", PYRAMID_TRANSFORM),
        matrixAttr("xformOp:transform:xform1", x1),
        matrixAttr("xformOp:transform:xform2", PYRAMID_X2),
      ],
      local_transform: local.toArray() as number[],
      world_transform: local.toArray() as number[],
    };
  }

  it("authors one outer matrix op at the default time and inserts it outermost", async () => {
    renderState.hasAnimated = true;
    renderState.time = 30;
    const viewer = makeViewer(new THREE.Object3D());
    const details = pyramidDetails(X1_30);
    stage.details = details;
    initGizmo(viewer, () => "translate");
    gizmoPolicy.kit!.onDragStart!();
    mockedGetPrimDetails.mockClear();
    stage.setAttributeValues.mockClear();

    const start = new THREE.Matrix4().fromArray(details.world_transform!);
    const end = new THREE.Matrix4().makeTranslation(5, 0, 3).multiply(start);
    await gizmoPolicy.kit!.onCommit!({ startWorld: start, endWorld: end });

    expect(gizmoPolicy.error).toBeNull();
    expect(stage.setAttributeValues).toHaveBeenCalledTimes(1);
    expect(mockedGetPrimDetails).not.toHaveBeenCalled();
    const writes = stage.setAttributeValues.mock.calls[0][0] as Array<{
      name: string;
      value: { type: string; data: unknown };
      time: number | null;
    }>;
    expect(writes.every((w) => w.time === null)).toBe(true);
    expect(writes.some((w) => w.name === "xformOp:translate")).toBe(false);
    const outer = writes.find((w) => w.name === "xformOp:transform:gizmo");
    expect(outer?.value.type).toBe("matrix4d");
    expect(outer?.value.data).toHaveLength(16);
    expect(writes.find((w) => w.name === "xformOpOrder")?.value.data).toEqual([
      "xformOp:transform:gizmo",
      ...PYRAMID_ORDER,
    ]);
  });

  it("keeps the dropped pyramid at the dragged position when the animation advances", async () => {
    renderState.hasAnimated = true;
    renderState.time = 30;
    const viewer = makeViewer(new THREE.Object3D());
    const details = pyramidDetails(X1_30);
    stage.details = details;
    initGizmo(viewer, () => "translate");
    gizmoPolicy.kit!.onDragStart!();
    stage.setAttributeValues.mockClear();

    const start = new THREE.Matrix4().fromArray(details.world_transform!);
    const end = new THREE.Matrix4().makeTranslation(5, 0, 3).multiply(start);
    await gizmoPolicy.kit!.onCommit!({ startWorld: start, endWorld: end });

    const writes = stage.setAttributeValues.mock.calls[0][0] as Array<{
      name: string;
      value: { type: string; data: unknown };
    }>;
    const order = writes.find((w) => w.name === "xformOpOrder")!.value.data as string[];
    const values = new Map<string, number[]>();
    for (const a of details.attributes) values.set(a.name, a.value.data as number[]);
    for (const w of writes) if (w.name !== "xformOpOrder") values.set(w.name, w.value.data as number[]);
    values.set("xformOp:transform:xform1", X1_60);
    const composed = new THREE.Matrix4();
    for (const entry of order) composed.multiply(new THREE.Matrix4().fromArray(values.get(entry)!));

    expect(composed.elements[12]).toBeCloseTo(5, 5);
    expect(composed.elements[13]).toBeCloseTo(0, 5);
    expect(composed.elements[14]).toBeCloseTo(-49, 5);
    const stackAt60 = new THREE.Matrix4()
      .fromArray(PYRAMID_TRANSFORM)
      .multiply(new THREE.Matrix4().fromArray(X1_60))
      .multiply(new THREE.Matrix4().fromArray(PYRAMID_X2));
    const expectedAt60 = new THREE.Matrix4().makeTranslation(5, 0, 3).multiply(stackAt60);
    expect(matricesClose(composed.toArray() as number[], expectedAt60.toArray() as number[])).toBe(true);
  });
});

describe("multi frame sync box reuse", () => {
  afterEach(() => {
    stage.selectedPaths = [];
    stage.selectedPath = "/Scene/Prim";
    stage.details = null;
  });

  it("anchors a multi selection from the helper boxes without traversing the nodes", () => {
    const group = new THREE.Group();
    const nodeA = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    nodeA.name = "/A";
    const nodeB = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    nodeB.name = "/B";
    nodeB.position.set(8, 0, 0);
    group.add(nodeA, nodeB);
    group.updateMatrixWorld(true);
    const viewer = makeViewer(nodeA);
    viewer.loadedGroup = group;
    viewer.selectionHelpers = [
      { box: new THREE.Box3(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1)) },
      { box: new THREE.Box3(new THREE.Vector3(7, -1, -1), new THREE.Vector3(9, 1, 1)) },
    ] as unknown as THREE.Box3Helper[];
    viewer.selectionNodes = [nodeA, nodeB];
    stage.selectedPath = "/A";
    stage.selectedPaths = ["/A", "/B"];
    stage.details = detailsAt(0);
    initGizmo(viewer, () => "translate");

    const setFromObject = vi.spyOn(THREE.Box3.prototype, "setFromObject");
    try {
      frameSyncGizmo(viewer);
      expect(setFromObject).not.toHaveBeenCalled();
    } finally {
      setFromObject.mockRestore();
    }
    expect(proxy().position.x).toBeCloseTo(4, 6);
  });
});
