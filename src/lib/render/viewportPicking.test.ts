import { describe, expect, it } from "vitest";
import * as THREE from "three";
import type { RenderNode } from "../stage/types.js";
import {
  PICK_DRAG_THRESHOLD_PX,
  firstPickableIntersection,
  instancerAncestorForRenderPath,
  isClickNotDrag,
  isPickClick,
  isPickReleaseClick,
  isSelectionModifierHeld,
  pointerToNdc,
  resolveRenderPathFromObject,
  shouldClearSelectionFromTreeClick,
  targetForRenderPath,
} from "./viewportPicking.js";
import * as pickingNs from "./viewportPicking.js";

function manifestNode(path: string, extra: Partial<RenderNode> = {}): RenderNode {
  return {
    path,
    name: path.split("/").pop() ?? "",
    type_name: "Xform",
    has_geometry: false,
    animated: false,
    geometry_animated: false,
    material: null,
    double_sided: false,
    instances: [],
    transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    visible: true,
    children: [],
    ...extra,
  };
}

function namedMesh(path: string, geometry = new THREE.BoxGeometry(1, 1, 1)): THREE.Mesh {
  const mesh = new THREE.Mesh(geometry);
  mesh.name = path;
  return mesh;
}

describe("isClickNotDrag", () => {
  it("accepts only a primary click under the drag threshold and outside the gizmo", () => {
    expect(PICK_DRAG_THRESHOLD_PX).toBe(5);
    expect(isClickNotDrag(0, 0, 0, false)).toBe(true);
    expect(isClickNotDrag(3, 4, 0, false)).toBe(false);
    expect(isClickNotDrag(4.99, 0, 0, false)).toBe(true);
    expect(isClickNotDrag(1, 1, 1, false)).toBe(false);
    expect(isClickNotDrag(0, 0, 0, true)).toBe(false);
  });
});

describe("pointerToNdc", () => {
  it("maps client coordinates into clip space", () => {
    const rect = { left: 100, top: 50, width: 200, height: 100 };
    expect(pointerToNdc(200, 100, rect)).toEqual([0, 0]);
    expect(pointerToNdc(100, 50, rect)).toEqual([-1, 1]);
    expect(pointerToNdc(300, 150, rect)).toEqual([1, -1]);
  });

  it("uses nonzero divisors for a collapsed rect", () => {
    const rect = { left: 0, top: 0, width: 0, height: 0 };
    expect(pointerToNdc(0, 0, rect)).toEqual([-1, 1]);
  });
});

describe("resolveRenderPathFromObject", () => {
  it("returns the closest named ancestor inside the loaded group", () => {
    const loadedGroup = new THREE.Group();
    const world = new THREE.Group();
    world.name = "/World";
    const box = new THREE.Group();
    box.name = "/World/Box";
    const mesh = new THREE.Mesh();
    loadedGroup.add(world);
    world.add(box);
    box.add(mesh);

    expect(resolveRenderPathFromObject(mesh, loadedGroup)).toBe("/World/Box");
    expect(resolveRenderPathFromObject(world, loadedGroup)).toBe("/World");
    expect(resolveRenderPathFromObject(loadedGroup, loadedGroup)).toBeNull();
  });

  it("rejects named objects that sit outside the loaded group", () => {
    const loadedGroup = new THREE.Group();
    const outsideRoot = new THREE.Group();
    const outside = new THREE.Mesh();
    outside.name = "/outside";
    outsideRoot.add(outside);

    expect(resolveRenderPathFromObject(outside, loadedGroup)).toBeNull();
    expect(resolveRenderPathFromObject(null, loadedGroup)).toBeNull();
  });
});

describe("instancerAncestorForRenderPath", () => {
  it("maps a synthetic prototype path to its instancer", () => {
    const manifest = [manifestNode("/ChessSet/Black/Pawns", { prototype_paths: ["/p"] })];
    expect(instancerAncestorForRenderPath("/ChessSet/Black/Pawns/__proto_0/Mesh", manifest)).toBe(
      "/ChessSet/Black/Pawns",
    );
  });

  it("maps a descendant of a prototype-bearing prim to that prim", () => {
    const manifest = [manifestNode("/World/Inst", { prototype_paths: ["/World/Inst/Proto"] })];
    expect(instancerAncestorForRenderPath("/World/Inst/Child", manifest)).toBe("/World/Inst");
  });

  it("returns null for an ordinary prim", () => {
    expect(instancerAncestorForRenderPath("/World/Box", [manifestNode("/World/Box")])).toBeNull();
  });
});

describe("targetForRenderPath", () => {
  it("maps a synthetic prototype child to the instancer with its instance id", () => {
    const manifest = [manifestNode("/Instancer", { prototype_paths: ["/p"] })];
    expect(targetForRenderPath("/Instancer/__proto_0/Mesh", manifest, true, 3)).toEqual({
      path: "/Instancer",
      renderNodePath: "/Instancer/__proto_0/Mesh",
      instanceId: 3,
    });
    expect(targetForRenderPath("/Instancer/__proto_0/Mesh", manifest, false, 3)).toEqual({
      path: "/Instancer",
      renderNodePath: "/Instancer/__proto_0/Mesh",
      instanceId: 3,
    });
  });

  it("prefers the instance root for native instance descendants", () => {
    const manifest = [manifestNode("/InstA"), manifestNode("/InstA/Child", { instance_root: "/InstA" })];
    expect(targetForRenderPath("/InstA/Child", manifest, true)).toEqual({
      path: "/InstA",
      renderNodePath: "/InstA/Child",
      instanceId: null,
    });
    expect(targetForRenderPath("/InstA/Child", manifest, false)).toEqual({
      path: "/InstA/Child",
      renderNodePath: "/InstA/Child",
      instanceId: null,
    });
  });

  it("returns null for unknown paths and keeps native instance roots as themselves", () => {
    const manifest = [manifestNode("/InstA", { instance_root: null })];
    expect(targetForRenderPath("/Unknown", manifest, true)).toBeNull();
    expect(targetForRenderPath("/InstA", manifest, true)).toEqual({
      path: "/InstA",
      renderNodePath: "/InstA",
      instanceId: null,
    });
  });
});

describe("firstPickableIntersection", () => {
  it("skips lines, invisible meshes, and outside meshes and preserves hit instance ids", () => {
    const loadedGroup = new THREE.Group();
    const boxGroup = new THREE.Group();
    boxGroup.name = "/World/Box";
    const visibleMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    boxGroup.add(visibleMesh);
    loadedGroup.add(boxGroup);

    const line = new THREE.Line(new THREE.BufferGeometry());
    const hiddenMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    hiddenMesh.visible = false;
    const hiddenParent = new THREE.Group();
    hiddenParent.visible = false;
    const hiddenChild = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    hiddenParent.add(hiddenChild);
    const outsideGroup = new THREE.Group();
    const outsideMesh = namedMesh("/foo");
    outsideGroup.add(outsideMesh);

    const hits = [
      { object: line, distance: 1 },
      { object: hiddenMesh, distance: 2 },
      { object: hiddenChild, distance: 3 },
      { object: outsideMesh, distance: 4 },
      { object: visibleMesh, distance: 5 },
    ] as unknown as THREE.Intersection[];

    expect(firstPickableIntersection(hits, loadedGroup)).toEqual({
      renderPath: "/World/Box",
      instanceId: null,
    });

    const instancedHit = [
      { object: visibleMesh, distance: 1, instanceId: 4 },
    ] as unknown as THREE.Intersection[];
    expect(firstPickableIntersection(instancedHit, loadedGroup)).toEqual({
      renderPath: "/World/Box",
      instanceId: 4,
    });
  });

  it("picks the near visible mesh through a real raycaster", () => {
    const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
    camera.position.set(0, 0, 10);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();

    const loadedGroup = new THREE.Group();
    const nearGroup = new THREE.Group();
    nearGroup.name = "/Near";
    nearGroup.add(new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2)));
    loadedGroup.add(nearGroup);
    const farGroup = new THREE.Group();
    farGroup.name = "/Far";
    const farMesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    farMesh.position.set(0, 0, -3);
    farGroup.add(farMesh);
    loadedGroup.add(farGroup);
    loadedGroup.updateMatrixWorld(true);

    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(new THREE.Vector2(0, 0), camera);
    const hits = raycaster.intersectObjects(loadedGroup.children, true);

    expect(firstPickableIntersection(hits, loadedGroup)).toEqual({
      renderPath: "/Near",
      instanceId: null,
    });
  });
});

describe("selection modifier helpers", () => {
  const modifiers = (overrides: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean }> = {}) => ({
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    ...overrides,
  });

  it("requires the configured modifier without the other modifier", () => {
    expect(isSelectionModifierHeld(modifiers({ ctrlKey: true }), "mod")).toBe(true);
    expect(isSelectionModifierHeld(modifiers({ metaKey: true }), "mod")).toBe(true);
    expect(isSelectionModifierHeld(modifiers({ ctrlKey: true, metaKey: true }), "mod")).toBe(true);
    expect(isSelectionModifierHeld(modifiers({ ctrlKey: true, altKey: true }), "mod")).toBe(false);
    expect(isSelectionModifierHeld(modifiers({ metaKey: true, altKey: true }), "mod")).toBe(false);
    expect(isSelectionModifierHeld(modifiers(), "mod")).toBe(false);

    expect(isSelectionModifierHeld(modifiers({ altKey: true }), "alt")).toBe(true);
    expect(isSelectionModifierHeld(modifiers({ altKey: true, ctrlKey: true }), "alt")).toBe(false);
    expect(isSelectionModifierHeld(modifiers({ altKey: true, metaKey: true }), "alt")).toBe(false);
    expect(isSelectionModifierHeld(modifiers(), "alt")).toBe(false);
  });

  it("requires both a click gesture and a held modifier", () => {
    expect(isPickClick(0, 0, 0, false, true)).toBe(true);
    expect(isPickClick(0, 0, 0, false, false)).toBe(false);
    expect(isPickClick(3, 4, 0, false, true)).toBe(false);
    expect(isPickClick(0, 0, 1, false, true)).toBe(false);
    expect(isPickClick(0, 0, 0, true, true)).toBe(false);
  });

  it("clears selection on tree background clicks, but not rows or the scrollbar", () => {
    expect(shouldClearSelectionFromTreeClick(true, 10, 200)).toBe(false);
    expect(shouldClearSelectionFromTreeClick(false, 10, 200)).toBe(true);
    expect(shouldClearSelectionFromTreeClick(false, 200, 200)).toBe(false);
    expect(shouldClearSelectionFromTreeClick(false, 199, 200)).toBe(true);
    expect(shouldClearSelectionFromTreeClick(false, -5, 200)).toBe(true);
  });
});

describe("isPickReleaseClick", () => {
  interface ReleaseInput {
    downX: number;
    downY: number;
    upX: number;
    upY: number;
    button: number;
    overGizmoAtDown: boolean;
    overGizmoAtUp: boolean;
    modifierHeldAtDown: boolean;
    modifierHeldAtUp: boolean;
  }

  const release = (overrides: Partial<ReleaseInput> = {}): ReleaseInput => ({
    downX: 100,
    downY: 100,
    upX: 100,
    upY: 100,
    button: 0,
    overGizmoAtDown: false,
    overGizmoAtUp: false,
    modifierHeldAtDown: true,
    modifierHeldAtUp: true,
    ...overrides,
  });

  it("accepts a plain modifier click on the background within the drag threshold", () => {
    expect(isPickReleaseClick(release())).toBe(true);
    expect(isPickReleaseClick(release({ upX: 104.9 }))).toBe(true);
    expect(isPickReleaseClick(release({ upX: 103, upY: 104 }))).toBe(false);
    expect(isPickReleaseClick(release({ modifierHeldAtUp: false }))).toBe(false);
    expect(isPickReleaseClick(release({ modifierHeldAtDown: false }))).toBe(false);
    expect(isPickReleaseClick(release({ button: 1 }))).toBe(false);
  });

  it("rejects a release that started on a gizmo even after the gizmo clears its axis", () => {
    expect(isPickReleaseClick(release({ overGizmoAtDown: true, overGizmoAtUp: false }))).toBe(false);
    expect(isPickReleaseClick(release({ overGizmoAtDown: false, overGizmoAtUp: true }))).toBe(false);
  });
});

describe("pickStillCurrent", () => {
  function callPickStillCurrent(
    seq: number,
    latestSeq: number,
    stageId: number,
    currentStageId: number,
    selectionAtStart: string | null,
    currentSelection: string | null,
  ): boolean {
    const fn = (
      pickingNs as unknown as {
        pickStillCurrent?: (
          seq: number,
          latestSeq: number,
          stageId: number,
          currentStageId: number,
          selectionAtStart: string | null,
          currentSelection: string | null,
        ) => boolean;
      }
    ).pickStillCurrent;
    if (typeof fn !== "function") throw new Error("pickStillCurrent export missing");
    return fn(seq, latestSeq, stageId, currentStageId, selectionAtStart, currentSelection);
  }

  it("accepts a pick whose sequence, stage and selection are unchanged", () => {
    expect(callPickStillCurrent(1, 1, 7, 7, "/A", "/A")).toBe(true);
  });

  it("rejects a pick when the selection changed during the manifest await", () => {
    expect(callPickStillCurrent(1, 1, 7, 7, "/A", "/B")).toBe(false);
    expect(callPickStillCurrent(1, 1, 7, 7, "/A", null)).toBe(false);
    expect(callPickStillCurrent(1, 1, 7, 7, null, "/B")).toBe(false);
  });

  it("rejects a pick when a newer pick or stage took over", () => {
    expect(callPickStillCurrent(1, 2, 7, 7, "/A", "/A")).toBe(false);
    expect(callPickStillCurrent(1, 1, 7, 8, "/A", "/A")).toBe(false);
  });
});
