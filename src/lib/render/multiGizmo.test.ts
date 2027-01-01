import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { matricesClose } from "./xformOps";
import {
  collectMultiTargetNodes,
  computeCommonDelta,
  computeMultiTargetLocals,
  meanBBoxCenters,
  meanWorldPositions,
  planMultiGizmoWrites,
} from "./multiGizmo";
import type { AttributeInfo, PrimDetails } from "../stage/types";

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function translate(x: number, y: number, z: number): number[] {
  return [...IDENTITY.slice(0, 12), x, y, z, 1];
}

function translateAttr(name: string, x: number, y: number, z: number): AttributeInfo {
  return {
    name,
    type_name: "double3",
    variability: "varying",
    authored: true,
    value: { type: "vec3d", data: [x, y, z] },
  };
}

function orderAttr(names: string[]): AttributeInfo {
  return {
    name: "xformOpOrder",
    type_name: "token[]",
    variability: "uniform",
    authored: true,
    value: { type: "token_array", data: names },
  };
}

function det(
  path: string,
  attrs: AttributeInfo[],
  local: number[] | null,
  over: Partial<PrimDetails> = {},
): PrimDetails {
  return {
    path,
    type_name: "Xform",
    kind: "component",
    is_active: true,
    is_instance: false,
    is_abstract: false,
    instance_of: null,
    attributes: attrs,
    metadata: [],
    variant_sets: [],
    composition_arcs: [],
    local_transform: local,
    world_transform: local,
    ...over,
  };
}

function translateStack(path: string, x: number, y: number, z: number): PrimDetails {
  return det(
    path,
    [translateAttr("xformOp:translate", x, y, z), orderAttr(["xformOp:translate"])],
    translate(x, y, z),
  );
}

describe("meanWorldPositions", () => {
  it("averages translations and returns zero for an empty list", () => {
    expect(meanWorldPositions([])).toEqual([0, 0, 0]);
    expect(meanWorldPositions([translate(0, 0, 0), translate(4, 2, 6)])).toEqual([2, 1, 3]);
  });
});

describe("meanBBoxCenters", () => {
  it("averages per-node bbox centers instead of node origins", () => {
    const geometry = new THREE.BoxGeometry(2, 2, 2);
    geometry.translate(0, 2, 0);
    const a = new THREE.Mesh(geometry);
    a.position.set(0, 0, 0);
    const b = new THREE.Mesh(geometry);
    b.position.set(4, 0, 6);
    const group = new THREE.Group();
    group.add(a, b);
    group.updateMatrixWorld(true);

    expect(meanBBoxCenters([a, b])).toEqual([2, 2, 3]);
  });

  it("is null for an empty list", () => {
    expect(meanBBoxCenters([])).toBeNull();
  });

  it("falls back to the world position for an empty box, with or without supplied boxes", () => {
    const empty = new THREE.Object3D();
    empty.position.set(10, 0, 0);
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    mesh.position.set(2, 4, 6);
    const group = new THREE.Group();
    group.add(empty, mesh);
    group.updateMatrixWorld(true);

    const meshBox = new THREE.Box3().setFromObject(mesh, false);
    for (const result of [
      meanBBoxCenters([empty, mesh]),
      meanBBoxCenters([empty, mesh], [undefined, meshBox]),
      meanBBoxCenters([empty, mesh], [new THREE.Box3(), meshBox]),
    ]) {
      expect(result).not.toBeNull();
      expect(result![0]).toBeCloseTo(6, 6);
      expect(result![1]).toBeCloseTo(2, 6);
      expect(result![2]).toBeCloseTo(3, 6);
    }
  });

  it("uses supplied boxes without traversing the nodes", () => {
    const a = new THREE.Object3D();
    const b = new THREE.Object3D();
    const boxA = new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(2, 2, 2));
    const boxB = new THREE.Box3(new THREE.Vector3(4, 4, 4), new THREE.Vector3(6, 6, 6));
    const spy = vi.spyOn(THREE.Box3.prototype, "setFromObject");
    try {
      const result = meanBBoxCenters([a, b], [boxA, boxB]);
      expect(spy).not.toHaveBeenCalled();
      expect(result).not.toBeNull();
      expect(result![0]).toBeCloseTo(3, 6);
      expect(result![1]).toBeCloseTo(3, 6);
      expect(result![2]).toBeCloseTo(3, 6);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("computeCommonDelta", () => {
  it("returns end * inv(start) without mutating the input arrays", () => {
    const start = translate(1, 2, 3);
    const end = translate(4, 5, 6);
    const startCopy = [...start];
    const endCopy = [...end];

    const delta = computeCommonDelta(start, end);

    expect(delta).toHaveLength(16);
    expect(matricesClose(delta, translate(3, 3, 3))).toBe(true);
    expect(start).toEqual(startCopy);
    expect(end).toEqual(endCopy);
  });
});

describe("computeMultiTargetLocals", () => {
  it("cancels non-identity group and parent transforms", () => {
    const local = new THREE.Matrix4().makeTranslation(12, 0, 0);
    const endLocal = new THREE.Matrix4().makeRotationZ(0.4).setPosition(1, 2, 3);
    const groups = [
      new THREE.Matrix4().makeRotationY(0.5).setPosition(100, 3, 0),
      new THREE.Matrix4().makeScale(2, 2, 2).setPosition(-50, 10, 7),
    ];

    for (const group of groups) {
      const startScene = group.clone().multiply(local).toArray() as number[];
      const endScene = group.clone().multiply(endLocal).toArray() as number[];

      const targets = computeMultiTargetLocals([local.toArray() as number[]], [startScene], [endScene]);

      expect(matricesClose(targets[0], endLocal.toArray() as number[])).toBe(true);
    }
  });
});

describe("collectMultiTargetNodes", () => {
  it("looks up each path and falls back to the primary node", () => {
    const group = new THREE.Group();
    const groupA = new THREE.Group();
    groupA.name = "/A";
    const groupB = new THREE.Group();
    groupB.name = "/B";
    group.add(groupA, groupB);
    const fallback = new THREE.Object3D();

    expect(collectMultiTargetNodes(["/A", "/B", "/C"], group, "/C", fallback)).toEqual([
      groupA,
      groupB,
      fallback,
    ]);
    expect(collectMultiTargetNodes(["/A", "/Missing"], group, "/C", fallback)).toEqual([groupA, null]);
  });
});

describe("planMultiGizmoWrites", () => {
  it("plans every prim in order with default-time op values", () => {
    const result = planMultiGizmoWrites(
      [
        { path: "/A", details: translateStack("/A", 0, 0, 0), targetLocalMatrix: translate(1, 2, 3) },
        { path: "/B", details: translateStack("/B", 0, 0, 0), targetLocalMatrix: translate(4, 5, 6) },
      ],
      "translate",
      null,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.batch).toHaveLength(2);
    expect(result.batch[0].path).toBe("/A");
    expect(result.batch[1].path).toBe("/B");
    expect(result.batch[0].clear_names).toEqual([]);
    expect(result.batch[0].writes).toEqual([
      { name: "xformOp:translate", value: { type: "double3", data: [1, 2, 3] }, time: null },
    ]);
    expect(result.batch[1].writes).toEqual([
      { name: "xformOp:translate", value: { type: "double3", data: [4, 5, 6] }, time: null },
    ]);
  });

  it("refuses the whole batch when a later prim is an instance proxy", () => {
    const result = planMultiGizmoWrites(
      [
        { path: "/A", details: translateStack("/A", 0, 0, 0), targetLocalMatrix: translate(1, 2, 3) },
        {
          path: "/Proxy",
          details: det(
            "/Proxy",
            [translateAttr("xformOp:translate", 0, 0, 0), orderAttr(["xformOp:translate"])],
            IDENTITY,
            { is_instance_proxy: true },
          ),
          targetLocalMatrix: translate(4, 5, 6),
        },
      ],
      "translate",
      null,
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("/Proxy");
    expect(result.error).toContain("inside a shared instance");
    expect("batch" in result).toBe(false);
  });

  it("refuses the whole batch when a later prim has an unsupported stack", () => {
    const result = planMultiGizmoWrites(
      [
        { path: "/A", details: translateStack("/A", 0, 0, 0), targetLocalMatrix: translate(1, 2, 3) },
        {
          path: "/B",
          details: det(
            "/B",
            [
              {
                name: "xformOp:flip",
                type_name: "float3",
                variability: "varying",
                authored: true,
                value: { type: "float3", data: [1, 2, 3] },
              },
              orderAttr(["xformOp:flip"]),
            ],
            IDENTITY,
          ),
          targetLocalMatrix: translate(4, 5, 6),
        },
      ],
      "translate",
      null,
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("/B");
    expect("batch" in result).toBe(false);
  });

  it("keeps xformOpOrder at the default time when authoring a playhead sample", () => {
    const emptyStack = det("/A", [], IDENTITY);
    const result = planMultiGizmoWrites(
      [{ path: "/A", details: emptyStack, targetLocalMatrix: translate(1, 2, 3) }],
      "translate",
      12,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const writes = result.batch[0].writes;
    expect(writes.find((w) => w.name === "xformOp:translate")?.time).toBe(12);
    expect(writes.find((w) => w.name === "xformOpOrder")?.time).toBeNull();
  });
});

describe("planMultiGizmoWrites default preservation", () => {
  it("refuses when a prim is missing default details for keyframe authoring", () => {
    const defaults = new Map([["/A", translateStack("/A", 1, 2, 3)]]);
    const result = planMultiGizmoWrites(
      [
        { path: "/A", details: translateStack("/A", 0, 0, 0), targetLocalMatrix: translate(4, 5, 6) },
        { path: "/B", details: translateStack("/B", 0, 0, 0), targetLocalMatrix: translate(7, 8, 9) },
      ],
      "translate",
      10,
      defaults,
    );

    expect(result).toEqual({ ok: false, error: "/B: missing default details for keyframe authoring" });
    expect("batch" in result).toBe(false);
  });

  it("prepends the default value at the default time for every prim when defaults exist", () => {
    const defaults = new Map([
      ["/A", translateStack("/A", 1, 2, 3)],
      ["/B", translateStack("/B", 7, 8, 9)],
    ]);
    const result = planMultiGizmoWrites(
      [
        { path: "/A", details: translateStack("/A", 0, 0, 0), targetLocalMatrix: translate(4, 5, 6) },
        { path: "/B", details: translateStack("/B", 0, 0, 0), targetLocalMatrix: translate(7, 8, 9) },
      ],
      "translate",
      10,
      defaults,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.batch[0].writes).toEqual([
      { name: "xformOp:translate", value: { type: "double3", data: [1, 2, 3] }, time: null },
      { name: "xformOp:translate", value: { type: "double3", data: [4, 5, 6] }, time: 10 },
    ]);
    expect(result.batch[1].writes).toEqual([
      { name: "xformOp:translate", value: { type: "double3", data: [7, 8, 9] }, time: null },
      { name: "xformOp:translate", value: { type: "double3", data: [7, 8, 9] }, time: 10 },
    ]);
  });

  it("keeps xformOpOrder at the default time when authoring samples with defaults", () => {
    const emptyStack = det("/A", [], IDENTITY);
    const defaults = new Map([["/A", translateStack("/A", 1, 2, 3)]]);
    const result = planMultiGizmoWrites(
      [{ path: "/A", details: emptyStack, targetLocalMatrix: translate(4, 5, 6) }],
      "translate",
      10,
      defaults,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const writes = result.batch[0].writes;
    expect(writes.filter((w) => w.name === "xformOp:translate").map((w) => w.time)).toEqual([null, 10]);
    expect(writes.find((w) => w.name === "xformOpOrder")?.time).toBeNull();
  });
});
