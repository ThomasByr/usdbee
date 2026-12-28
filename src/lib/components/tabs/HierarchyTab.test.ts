// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), convertFileSrc: (p: string) => p }));

import { buildScene } from "#lib/render/sceneBuilder.js";
import { bindSelectionBox } from "#lib/render/sceneIntegration.js";
import type { RenderNode } from "#lib/stage/types.js";

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
function node(overrides: Partial<RenderNode>): RenderNode {
  return {
    path: "/World",
    name: "World",
    type_name: "Xform",
    has_geometry: false,
    animated: false,
    geometry_animated: false,
    material: null,
    double_sided: false,
    instances: [],
    transform: IDENTITY,
    visible: true,
    children: [],
    ...overrides,
  };
}

function packedTriangle(): ArrayBuffer {
  const buffer = new ArrayBuffer(20 + 9 * 4 + 3 * 4);
  const view = new DataView(buffer);
  view.setUint32(0, 0x55534442, true);
  view.setUint32(4, 1, true);
  view.setUint32(8, 3, true);
  view.setUint32(12, 3, true);
  view.setUint32(16, 0, true);
  new Float32Array(buffer, 20, 9).set([-1, 0, 0, 1, 0, 0, 0, 1, 0]);
  new Uint32Array(buffer, 56, 3).set([0, 1, 2]);
  return buffer;
}

const mesh = node({
  path: "/World/PlasticBall",
  name: "PlasticBall",
  type_name: "Mesh",
  has_geometry: true,
});
const material = node({
  path: "/World/Looks/Plastic",
  name: "Plastic",
  type_name: "Material",
});
const manifest = [
  node({
    children: [mesh, node({ path: "/World/Looks", name: "Looks", type_name: "Scope", children: [material] })],
  }),
];

async function buildViewer() {
  const loadedGroup = await buildScene(manifest, {
    getGeometry: async () => packedTriangle(),
    getMaterial: async () => ({ name: "Plastic", surface: null }),
    loadTexture: async () => new THREE.Texture(),
  });
  const scene = new THREE.Scene();
  scene.add(loadedGroup);
  return { scene, loadedGroup, selectedNode: null, selectionHelper: null } as {
    scene: THREE.Scene;
    loadedGroup: THREE.Group;
    selectedNode: THREE.Object3D | null;
    selectionHelper: THREE.Box3Helper | null;
  };
}

describe("HierarchyTab selection bounds", () => {
  it("does not render the default two-unit Box3Helper for an empty prim", async () => {
    const viewer = await buildViewer();
    const target = viewer.loadedGroup.getObjectByName("/World/Looks/Plastic") ?? null;
    expect(target).not.toBeNull();

    bindSelectionBox(viewer, target);

    expect(viewer.selectionHelper).not.toBeNull();
    expect(viewer.selectionHelper!.box.isEmpty()).toBe(true);
    expect(viewer.selectionHelper!.visible).toBe(false);
  });

  it("keeps a mesh selection visible with tight bounds", async () => {
    const viewer = await buildViewer();
    const target = viewer.loadedGroup.getObjectByName("/World/PlasticBall") ?? null;
    expect(target).not.toBeNull();

    bindSelectionBox(viewer, target);

    expect(viewer.selectionHelper).not.toBeNull();
    expect(viewer.selectionHelper!.visible).toBe(true);
    expect(viewer.selectionHelper!.box.min.toArray()).toEqual([-1, 0, 0]);
    expect(viewer.selectionHelper!.box.max.toArray()).toEqual([1, 1, 0]);
  });
});
