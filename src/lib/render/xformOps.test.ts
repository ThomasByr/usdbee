// composeOpUpdate tests: the gizmo's delta -> op math is
// pure and pinned here. Conventions (see src/lib/render/sceneBuilder.ts):
// a USD row-major row-vector [f64; 16] and a three.js Matrix4 store the
// same 16 numbers in the same order (translation at 12-14), and the
// composed local matrix is the list-order product of the op matrices in
// three.js terms (first-listed op = most global).

import { describe, expect, it } from "vitest";
import * as THREE from "three";
import type { AttributeInfo, PrimDetails } from "../stage/types";
import {
  baseXformOpKind,
  canComposeOrder,
  clearTransformWrites,
  composeOpUpdate,
  composeOuterOffsetWrites,
  evaluateGizmoGate,
  matricesClose,
  readXformOpOrder,
  resetTransformWrites,
  transformWriteTime,
  type OpWrite,
  type TransformWriteTiming,
} from "./xformOps";
import { computePivotWorld } from "./gizmoSettings";

function attr(name: string, declared: string, vecType: string, data: unknown): AttributeInfo {
  return {
    name,
    type_name: declared,
    variability: "varying",
    authored: true,
    value: { type: vecType, data },
  };
}

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function rad(deg: number): number {
  return (deg * Math.PI) / 180;
}

function rotZ(deg: number): THREE.Matrix4 {
  return new THREE.Matrix4().makeRotationZ(rad(deg));
}

function translation(x: number, y: number, z: number): THREE.Matrix4 {
  return new THREE.Matrix4().makeTranslation(x, y, z);
}

function scaleOf(x: number, y: number, z: number): THREE.Matrix4 {
  return new THREE.Matrix4().makeScale(x, y, z);
}

// list-order product in three.js terms: first-listed op is left-most.
function compose(ops: THREE.Matrix4[]): number[] {
  const m = new THREE.Matrix4();
  for (const op of ops) m.multiply(op);
  return m.toArray() as number[];
}

function vec(data: number[]): number[] {
  return data;
}

// The matrix one emitted op write recomposes to (mirrors opMatrix for the
// ops the gizmo authors: translate, rotateXYZ = Rz·Ry·Rx, scale).
function writeMatrix(name: string, data: number[]): THREE.Matrix4 {
  if (name === "xformOp:translate") return translation(data[0], data[1], data[2]);
  if (name === "xformOp:scale") return scaleOf(data[0], data[1], data[2]);
  return new THREE.Matrix4()
    .makeRotationZ(rad(data[2]))
    .multiply(new THREE.Matrix4().makeRotationY(rad(data[1])))
    .multiply(new THREE.Matrix4().makeRotationX(rad(data[0])));
}

// Recomposition of a composeOpUpdate result: list-order product of the
// writes' values in the emitted xformOpOrder.
function recomposed(result: { writes: { name: string; data: number[] | string[] }[] }): number[] {
  const known = ["xformOp:translate", "xformOp:rotateXYZ", "xformOp:scale"];
  const order =
    (result.writes.find((w) => w.name === "xformOpOrder")?.data as string[] | undefined) ??
    known.filter((op) => result.writes.some((w) => w.name === op));
  return compose(
    order.map((entry) => writeMatrix(entry, result.writes.find((w) => w.name === entry)!.data as number[])),
  );
}

describe("composeOpUpdate", () => {
  it("returns the unchanged op value for a zero-delta drag", () => {
    const local = compose([translation(10, 0, 0)]);
    const result = composeOpUpdate({
      mode: "translate",
      order: ["xformOp:translate"],
      attrs: [attr("xformOp:translate", "double3", "vec3d", vec([10, 0, 0]))],
      localMatrix: local,
      targetLocalMatrix: local,
    });

    expect(result).toEqual({
      ok: true,
      writes: [{ name: "xformOp:translate", type: "double3", data: [10, 0, 0] }],
    });
  });

  it("adds a parent-space delta to an existing translate under a rotation", () => {
    // order [rotateZ 90, translate (1,0,0)]: translate acts in the rotated
    // frame. Moving +Y in parent space means +X in that frame, so the
    // authored translate goes (1,0,0) -> (2,0,0).
    const local = compose([rotZ(90), translation(1, 0, 0)]);
    const target = compose([translation(0, 1, 0), rotZ(90), translation(1, 0, 0)]);
    const result = composeOpUpdate({
      mode: "translate",
      order: ["xformOp:rotateZ", "xformOp:translate"],
      attrs: [
        attr("xformOp:rotateZ", "float", "float", 90),
        attr("xformOp:translate", "double3", "vec3d", vec([1, 0, 0])),
      ],
      localMatrix: local,
      targetLocalMatrix: target,
    });

    expect(result).toEqual({
      ok: true,
      writes: [{ name: "xformOp:translate", type: "double3", data: [2, 0, 0] }],
    });
  });

  it("creates a translate op and appends it to xformOpOrder when none exists", () => {
    // Appended at the END of the order = most-local, so the authored value
    // lives in the prim's pre-rotation frame: inv(Rz90)*(1,0,0) = (0,-1,0).
    const local = compose([rotZ(90)]);
    const target = compose([translation(1, 0, 0), rotZ(90)]);
    const result = composeOpUpdate({
      mode: "translate",
      order: ["xformOp:rotateXYZ"],
      attrs: [attr("xformOp:rotateXYZ", "float3", "vec3f", vec([0, 0, 90]))],
      localMatrix: local,
      targetLocalMatrix: target,
    });

    expect(result).toEqual({
      ok: true,
      writes: [
        { name: "xformOp:translate", type: "double3", data: [0, -1, 0] },
        {
          name: "xformOpOrder",
          type: "token_array",
          data: ["xformOp:rotateXYZ", "xformOp:translate"],
        },
      ],
    });
  });

  it("authors XYZ Euler degrees into an existing rotateXYZ op", () => {
    const local = compose([rotZ(90)]);
    const target = compose([rotZ(120)]);
    const result = composeOpUpdate({
      mode: "rotate",
      order: ["xformOp:rotateXYZ"],
      attrs: [attr("xformOp:rotateXYZ", "float3", "vec3f", vec([0, 0, 90]))],
      localMatrix: local,
      targetLocalMatrix: target,
    });

    expect(result).toEqual({
      ok: true,
      writes: [{ name: "xformOp:rotateXYZ", type: "float3", data: [0, 0, 120] }],
    });
  });

  it("creates a rotateXYZ op under a translate and appends it to the order", () => {
    // Rotating 90 deg about the moved origin: the new most-local op is a
    // plain Rz(90) in the prim's frame; the translate above it is untouched.
    const local = compose([translation(5, 0, 0)]);
    const target = compose([translation(5, 0, 0), rotZ(90)]);
    const result = composeOpUpdate({
      mode: "rotate",
      order: ["xformOp:translate"],
      attrs: [attr("xformOp:translate", "double3", "vec3d", vec([5, 0, 0]))],
      localMatrix: local,
      targetLocalMatrix: target,
    });

    expect(result).toEqual({
      ok: true,
      writes: [
        { name: "xformOp:rotateXYZ", type: "float3", data: [0, 0, 90] },
        {
          name: "xformOpOrder",
          type: "token_array",
          data: ["xformOp:translate", "xformOp:rotateXYZ"],
        },
      ],
    });
  });

  it("re-authors an existing scale op from the gizmo's scale factors", () => {
    const local = compose([scaleOf(2, 2, 2)]);
    const target = compose([scaleOf(3, 2, 2)]);
    const result = composeOpUpdate({
      mode: "scale",
      order: ["xformOp:scale"],
      attrs: [attr("xformOp:scale", "float3", "vec3f", vec([2, 2, 2]))],
      localMatrix: local,
      targetLocalMatrix: target,
    });

    expect(result).toEqual({
      ok: true,
      writes: [{ name: "xformOp:scale", type: "float3", data: [3, 2, 2] }],
    });
  });

  it("creates the first op and authors xformOpOrder from scratch on a plain prim", () => {
    // No authored xformOpOrder at all: the evaluator reports the identity
    // local transform, and the create-op path must also author
    // xformOpOrder = [<op>] (not just append to an existing one).
    const target = compose([translation(2, 0, 0)]);
    const result = composeOpUpdate({
      mode: "translate",
      order: [],
      attrs: [],
      localMatrix: IDENTITY,
      targetLocalMatrix: target,
    });

    expect(result).toEqual({
      ok: true,
      writes: [
        { name: "xformOp:translate", type: "double3", data: [2, 0, 0] },
        { name: "xformOpOrder", type: "token_array", data: ["xformOp:translate"] },
      ],
    });
  });

  it("pairs non-XYZ triplet components by axis name, matching the Rust evaluator", () => {
    // xformOp:rotateZYX (10, 40, 70): each axis takes ITS OWN vec3 component
    // (X->10, Y->40, Z->70 — the USD rotateABC contract, not the positional
    // slots), multiplied in letter order with the first-named letter leftmost
    // (row-vector): Rz(70)·Ry(40)·Rx(10), hand-computed row-major (the same
    // 16 numbers as the three.js column-major array, mirrored by the Rust
    // fixture pin in values.rs on the same angles):
    const local = [
      0.262003, 0.963592, -0.05333, 0, -0.719846, 0.231937, 0.654237, 0, 0.642788, -0.133022, 0.754407, 0, 0,
      0, 0, 1,
    ];
    // The angles DISCRIMINATE the pairings: a positional pairing
    // (Z->v0, X->v2) composes a different matrix, so the divergence guard
    // below catches a wrong pairing.
    const target = compose([translation(0, 1, 0), new THREE.Matrix4().fromArray(local)]);
    const result = composeOpUpdate({
      mode: "translate",
      order: ["xformOp:rotateZYX"],
      attrs: [attr("xformOp:rotateZYX", "float3", "vec3f", vec([10, 40, 70]))],
      localMatrix: local,
      targetLocalMatrix: target,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.writes).toHaveLength(2);
    // The created translate is most-local: t = R^-1·(0,1,0), which the
    // axis-name pairing pins as (0.963592, 0.231937, -0.133022) (float
    // noise rounded for the comparison).
    expect(result.writes[0]).toMatchObject({
      name: "xformOp:translate",
      type: "double3",
    });
    expect(result.writes[0].data.map((v) => +Number(v).toFixed(6))).toEqual([0.963592, 0.231937, -0.133022]);
    expect(result.writes[1]).toEqual({
      name: "xformOpOrder",
      type: "token_array",
      data: ["xformOp:rotateZYX", "xformOp:translate"],
    });
  });

  it("authors the pivot translation for an off-origin rotate drag", () => {
    // Translate (10,0,0) authored, the prim rotated
    // 90° about the anchor (12,1,0) — its origin (10,0,0) must land at
    // (13,-1,0).
    const local = compose([translation(10, 0, 0)]);
    const target = compose([translation(13, -1, 0), rotZ(90)]);
    const result = composeOpUpdate({
      mode: "rotate",
      order: ["xformOp:translate"],
      attrs: [attr("xformOp:translate", "double3", "vec3d", vec([10, 0, 0]))],
      localMatrix: local,
      targetLocalMatrix: target,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.writes).toEqual([
      { name: "xformOp:rotateXYZ", type: "float3", data: [0, 0, 90] },
      { name: "xformOp:translate", type: "double3", data: [13, -1, 0] },
      { name: "xformOpOrder", type: "token_array", data: ["xformOp:translate", "xformOp:rotateXYZ"] },
    ]);
    expect(matricesClose(recomposed(result), target)).toBe(true);
  });

  it("re-authors the translate for a rotate about an off-origin anchor", () => {
    // Translate (10,0,0), anchor (10,2,0), Rz90 — the
    // authored translate must become (12,2,0), not stay (10,0,0).
    const local = compose([translation(10, 0, 0)]);
    const target = compose([translation(12, 2, 0), rotZ(90)]);
    const result = composeOpUpdate({
      mode: "rotate",
      order: ["xformOp:translate"],
      attrs: [attr("xformOp:translate", "double3", "vec3d", vec([10, 0, 0]))],
      localMatrix: local,
      targetLocalMatrix: target,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.writes).toEqual([
      { name: "xformOp:rotateXYZ", type: "float3", data: [0, 0, 90] },
      { name: "xformOp:translate", type: "double3", data: [12, 2, 0] },
      { name: "xformOpOrder", type: "token_array", data: ["xformOp:translate", "xformOp:rotateXYZ"] },
    ]);
    expect(matricesClose(recomposed(result), target)).toBe(true);
  });

  it("creates a translate op at the front of the order for an off-origin rotate on an op-less prim", () => {
    // No authored ops: the pivot residual must be split into a leading
    // translate (most-global) plus the new rotateXYZ, both listed in the
    // authored xformOpOrder.
    const target = compose([translation(3, -1, 0), rotZ(90)]);
    const result = composeOpUpdate({
      mode: "rotate",
      order: [],
      attrs: [],
      localMatrix: IDENTITY,
      targetLocalMatrix: target,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.writes).toEqual([
      { name: "xformOp:rotateXYZ", type: "float3", data: [0, 0, 90] },
      { name: "xformOp:translate", type: "double3", data: [3, -1, 0] },
      { name: "xformOpOrder", type: "token_array", data: ["xformOp:translate", "xformOp:rotateXYZ"] },
    ]);
    expect(matricesClose(recomposed(result), target)).toBe(true);
  });

  it("authors the pivot translation for an off-origin scale drag", () => {
    // Scale 3x about the anchor (1,1,0): the desired local matrix is
    // T(a)·S(3)·T(-a), which recomposes as translate (-2,-2,0) then
    // scale (3,3,3).
    const local = compose([scaleOf(2, 2, 2)]);
    const target = compose([translation(1, 1, 0), scaleOf(3, 3, 3), translation(-1, -1, 0)]);
    const result = composeOpUpdate({
      mode: "scale",
      order: ["xformOp:scale"],
      attrs: [attr("xformOp:scale", "float3", "vec3f", vec([2, 2, 2]))],
      localMatrix: local,
      targetLocalMatrix: target,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.writes).toEqual([
      { name: "xformOp:scale", type: "float3", data: [3, 3, 3] },
      { name: "xformOp:translate", type: "double3", data: [-2, -2, 0] },
      { name: "xformOpOrder", type: "token_array", data: ["xformOp:translate", "xformOp:scale"] },
    ]);
    expect(matricesClose(recomposed(result), target)).toBe(true);
  });

  it("refuses an off-origin drag whose residual is not a pure translation", () => {
    // A rotate target with shear in it: the pivot residual carries a
    // linear part no translate op can absorb — refuse rather than guess.
    const local = compose([rotZ(90)]);
    const target = compose([rotZ(90), scaleOf(2, 1, 1)]);
    const result = composeOpUpdate({
      mode: "rotate",
      order: ["xformOp:rotateXYZ"],
      attrs: [attr("xformOp:rotateXYZ", "float3", "vec3f", vec([0, 0, 90]))],
      localMatrix: local,
      targetLocalMatrix: target,
    });

    expect(result).toMatchObject({ ok: false });
    if (result.ok) return;
    expect(result.error).toContain("pure translation");
  });

  it("refuses stacks it cannot evaluate (unsupported op, missing values, mid-stack reset, mismatch)", () => {
    expect(
      composeOpUpdate({
        mode: "translate",
        order: ["xformOp:flip"],
        attrs: [attr("xformOp:flip", "float3", "float3", [1, 2, 3])],
        localMatrix: IDENTITY,
        targetLocalMatrix: IDENTITY,
      }),
    ).toMatchObject({ ok: false });

    expect(
      composeOpUpdate({
        mode: "translate",
        order: ["xformOp:translate"],
        attrs: [],
        localMatrix: IDENTITY,
        targetLocalMatrix: IDENTITY,
      }),
    ).toMatchObject({ ok: false });

    expect(
      composeOpUpdate({
        mode: "translate",
        order: ["xformOp:translate", "!resetXformStack!", "xformOp:rotateZ"],
        attrs: [
          attr("xformOp:translate", "double3", "vec3d", vec([1, 0, 0])),
          attr("xformOp:rotateZ", "float", "float", 90),
        ],
        localMatrix: IDENTITY,
        targetLocalMatrix: IDENTITY,
      }),
    ).toMatchObject({ ok: false });

    // Composed ops disagree with the stage-evaluator matrix: refuse.
    expect(
      composeOpUpdate({
        mode: "translate",
        order: ["xformOp:translate"],
        attrs: [attr("xformOp:translate", "double3", "vec3d", vec([10, 0, 0]))],
        localMatrix: IDENTITY,
        targetLocalMatrix: IDENTITY,
      }),
    ).toMatchObject({ ok: false });
  });
});

describe("evaluateGizmoGate", () => {
  function details(overrides: Record<string, unknown>): PrimDetails {
    return {
      path: "/A",
      is_active: true,
      is_instance: false,
      instance_of: null,
      local_transform: IDENTITY,
      world_transform: IDENTITY,
      ...overrides,
    } as PrimDetails;
  }

  it("enables a plain prim with no authored xformOpOrder", () => {
    // A prim with NO order reports identity transforms and the
    // gate must ENABLE it (the create-op path authors the order too).
    expect(
      evaluateGizmoGate("/World/Ball", details({ path: "/World/Ball", local_transform: IDENTITY })),
    ).toEqual({
      attachable: true,
      message: null,
    });
    expect(evaluateGizmoGate(null, details({}))).toEqual({ attachable: false, message: null });
    expect(evaluateGizmoGate("/World/Ball", null)).toEqual({ attachable: false, message: null });
  });

  it("disables only genuinely unsupported stacks, instance proxies and inactive prims", () => {
    expect(evaluateGizmoGate("/A", details({ local_transform: null }))).toMatchObject({
      attachable: false,
    });
    expect(evaluateGizmoGate("/A", details({ world_transform: null }))).toMatchObject({
      attachable: false,
    });
    const disabled = evaluateGizmoGate("/A", details({ local_transform: null }));
    expect(disabled.message).toContain("not editable");

    expect(evaluateGizmoGate("/A", details({ is_active: false, local_transform: null })).message).toContain(
      "inactive",
    );
    const proxy = evaluateGizmoGate("/A", details({ is_instance_proxy: true }));
    expect(proxy).toEqual({
      attachable: false,
      message: "inside a shared instance — transform the instance root or edit its prototype",
    });
  });

  it("enables native instance roots while refusing instance proxy children", () => {
    expect(
      evaluateGizmoGate(
        "/A",
        details({
          is_instance: true,
          is_instance_proxy: false,
          instance_of: "/Proto",
          local_transform: IDENTITY,
          world_transform: IDENTITY,
        }),
      ),
    ).toEqual({ attachable: true, message: null });
    // A payload without the flag still treats an instance root as editable.
    expect(evaluateGizmoGate("/A", details({ is_instance: true, instance_of: "/Proto" }))).toEqual({
      attachable: true,
      message: null,
    });
  });

  it("detaches while the shown details belong to another prim", () => {
    // Selection fetch in flight: the previous prim's details stay on screen.
    const stale = details({ path: "/World/Ball" });
    expect(evaluateGizmoGate("/World/Other", stale)).toEqual({ attachable: false, message: null });
    expect(evaluateGizmoGate("/World/Ball", stale)).toEqual({ attachable: true, message: null });
  });
});

describe("matricesClose", () => {
  it("treats a zero-delta drag as unchanged", () => {
    const local = compose([rotZ(90), translation(1, 2, 3)]);
    const target = compose([translation(0, 0, 1e-9), rotZ(90), translation(1, 2, 3)]);
    expect(matricesClose(local, target)).toBe(true);
    expect(matricesClose(local, compose([translation(1, 0, 0), rotZ(90), translation(1, 2, 3)]))).toBe(false);
  });
});

// Evaluates an xformOpOrder against attributes using only THREE (the op
// matrices are recomputed independently of composeOpUpdate's opMatrix).
function evalStack(order: string[], attrs: AttributeInfo[]): number[] {
  const m = new THREE.Matrix4();
  for (const entry of order) {
    if (entry === "!resetXformStack!") continue;
    const a = attrs.find((x) => x.name === entry);
    const d = a?.value.data;
    const base = entry.slice("xformOp:".length).split(":")[0];
    let op: THREE.Matrix4;
    if (base === "transform") {
      op = new THREE.Matrix4().fromArray(d as number[]);
    } else if (base === "translate") {
      const v = d as number[];
      op = translation(v[0], v[1], v[2]);
    } else if (base === "scale") {
      const v = d as number[];
      op = scaleOf(v[0], v[1], v[2]);
    } else if (base === "translateX") {
      op = translation(d as number, 0, 0);
    } else if (base === "translateY") {
      op = translation(0, d as number, 0);
    } else if (base === "translateZ") {
      op = translation(0, 0, d as number);
    } else if (base === "scaleX") {
      op = scaleOf(d as number, 1, 1);
    } else if (base === "scaleY") {
      op = scaleOf(1, d as number, 1);
    } else if (base === "scaleZ") {
      op = scaleOf(1, 1, d as number);
    } else if (base === "rotateXYZ") {
      const v = d as number[];
      op = new THREE.Matrix4()
        .makeRotationZ(rad(v[2]))
        .multiply(new THREE.Matrix4().makeRotationY(rad(v[1])))
        .multiply(new THREE.Matrix4().makeRotationX(rad(v[0])));
    } else if (base === "orient") {
      const [w, x, y, z] = d as number[];
      const imagLen = Math.hypot(x, y, z);
      op =
        imagLen <= 1e-10
          ? new THREE.Matrix4()
          : new THREE.Matrix4().makeRotationAxis(
              new THREE.Vector3(x / imagLen, y / imagLen, z / imagLen),
              2 * Math.acos(Math.min(1, Math.max(-1, w))),
            );
    } else {
      throw new Error(`test helper does not evaluate ${entry}`);
    }
    m.multiply(op);
  }
  return m.toArray() as number[];
}

// Applies OpWrite[] onto a copy of the stack and recomposes it.
function recomposedStack(order: string[], attrs: AttributeInfo[], writes: OpWrite[]): number[] {
  const orderWrite = writes.find((w) => w.name === "xformOpOrder");
  const nextOrder = orderWrite ? [...(orderWrite.data as string[])] : [...order];
  const nextAttrs = attrs.map((a) => ({ ...a, value: { ...a.value } }));
  for (const w of writes) {
    if (w.name === "xformOpOrder") continue;
    const existing = nextAttrs.find((a) => a.name === w.name);
    if (existing) {
      existing.value = { ...existing.value, type: w.type, data: w.data };
    } else {
      nextAttrs.push(attr(w.name, w.type, w.type, w.data));
    }
  }
  return evalStack(nextOrder, nextAttrs);
}

describe("extended op evaluation", () => {
  it("solves around matrix4d xformOp:transform via sibling TRS target when preserveRepresentation is false", () => {
    const M = new THREE.Matrix4().makeRotationX(Math.PI / 2).setPosition(1, 2, 3);
    const order = ["xformOp:transform"];
    const attrs = [attr("xformOp:transform", "matrix4d", "matrix4d", M.toArray())];
    const localMatrix = M.toArray() as number[];
    const target = new THREE.Matrix4().makeTranslation(5, 0, 0).multiply(M);
    const targetLocalMatrix = target.toArray() as number[];
    const res = composeOpUpdate({
      mode: "translate",
      order,
      attrs,
      localMatrix,
      targetLocalMatrix,
      preserveRepresentation: false,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const w = res.writes.find((x) => x.name === "xformOp:translate");
    expect(w).toBeDefined();
    expect(Array.isArray(w?.data)).toBe(true);
    expect(matricesClose(recomposedStack(order, attrs, res.writes), targetLocalMatrix)).toBe(true);
    expect(order).toEqual(["xformOp:transform"]);
  });

  it.each([
    ["xformOp:translateX", 0],
    ["xformOp:translateY", 1],
    ["xformOp:translateZ", 2],
  ])("solves single-axis %s via sibling translate op", (name, axis) => {
    const offset = [0, 0, 0];
    offset[axis] = 4;
    const localMatrix = translation(offset[0], offset[1], offset[2]).toArray() as number[];
    const targetLocalMatrix = translation(7, 8, 9).toArray() as number[];
    const order = [name];
    const attrs = [attr(name, "float", "float", 4)];
    const res = composeOpUpdate({ mode: "translate", order, attrs, localMatrix, targetLocalMatrix });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(matricesClose(recomposedStack(order, attrs, res.writes), targetLocalMatrix)).toBe(true);
  });

  it.each([
    ["xformOp:scaleX", 0],
    ["xformOp:scaleY", 1],
    ["xformOp:scaleZ", 2],
  ])("solves single-axis %s and keeps other axes at 1", (name, axis) => {
    const localScales = [1, 1, 1];
    localScales[axis] = 2;
    const targetScales = [1, 1, 1];
    targetScales[axis] = 3;
    const localMatrix = scaleOf(localScales[0], localScales[1], localScales[2]).toArray() as number[];
    const targetLocalMatrix = scaleOf(
      targetScales[0],
      targetScales[1],
      targetScales[2],
    ).toArray() as number[];
    const order = [name];
    const attrs = [attr(name, "float", "float", 2)];
    const res = composeOpUpdate({ mode: "scale", order, attrs, localMatrix, targetLocalMatrix });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(matricesClose(recomposedStack(order, attrs, res.writes), targetLocalMatrix)).toBe(true);
  });

  it("evaluates orient unit and non-unit quats with Rust from_quat formula", () => {
    const unit = Math.SQRT1_2;
    const rotX90 = new THREE.Matrix4().makeRotationX(Math.PI / 2);
    const unitAttrs = [attr("xformOp:orient", "quatd", "quatd", [unit, unit, 0, 0])];
    const unitTarget = new THREE.Matrix4().makeTranslation(3, 0, 0).multiply(rotX90);
    const unitRes = composeOpUpdate({
      mode: "translate",
      order: ["xformOp:orient"],
      attrs: unitAttrs,
      localMatrix: rotX90.toArray() as number[],
      targetLocalMatrix: unitTarget.toArray() as number[],
    });
    expect(unitRes.ok).toBe(true);
    if (!unitRes.ok) return;
    expect(
      matricesClose(
        recomposedStack(["xformOp:orient"], unitAttrs, unitRes.writes),
        unitTarget.toArray() as number[],
      ),
    ).toBe(true);

    const localAngle = 2 * Math.acos(0.8);
    const nonUnitLocal = new THREE.Matrix4().makeRotationAxis(new THREE.Vector3(1, 0, 0), localAngle);
    const nonUnitTarget = new THREE.Matrix4().makeRotationZ(0.2).multiply(nonUnitLocal);
    const nonUnitAttrs = [attr("xformOp:orient", "quatd", "quatd", [0.8, 0.8, 0, 0])];
    const nonUnitRes = composeOpUpdate({
      mode: "rotate",
      order: ["xformOp:orient"],
      attrs: nonUnitAttrs,
      localMatrix: nonUnitLocal.toArray() as number[],
      targetLocalMatrix: nonUnitTarget.toArray() as number[],
    });
    expect(nonUnitRes.ok).toBe(true);
    if (!nonUnitRes.ok) return;
    expect(nonUnitRes.writes.some((w) => w.name !== "xformOpOrder")).toBe(true);
    expect(nonUnitRes.writes.map((w) => w.name)).toEqual(["xformOp:orient"]);
    expect(nonUnitRes.writes[0].type).toBe("quatd");
    expect(nonUnitRes.writes[0].data).toHaveLength(4);
    expect(
      matricesClose(
        recomposedStack(["xformOp:orient"], nonUnitAttrs, nonUnitRes.writes),
        nonUnitTarget.toArray() as number[],
      ),
    ).toBe(true);

    const identityAttrs = [attr("xformOp:orient", "quatd", "quatd", [0.5, 0, 0, 0])];
    const identityRes = composeOpUpdate({
      mode: "translate",
      order: ["xformOp:orient"],
      attrs: identityAttrs,
      localMatrix: IDENTITY,
      targetLocalMatrix: IDENTITY,
    });
    expect(identityRes.ok).toBe(true);
    if (!identityRes.ok) return;
    expect(
      matricesClose(recomposedStack(["xformOp:orient"], identityAttrs, identityRes.writes), IDENTITY),
    ).toBe(true);
  });

  it("baseXformOpKind and readXformOpOrder follow exact spellings", () => {
    expect(baseXformOpKind("xformOp:translate:pivot")).toBe("translate");
    expect(baseXformOpKind("!invert!xformOp:transform")).toBe("transform");
    expect(baseXformOpKind("!inverted!xformOp:scale")).toBe("scale");
    expect(baseXformOpKind("!resetXformStack!")).toBeNull();
    expect(baseXformOpKind("xformOpOrder")).toBeNull();
    expect(baseXformOpKind("xformOp:")).toBeNull();

    const data = ["xformOp:translate", "xformOp:scale"];
    const got = readXformOpOrder([attr("xformOpOrder", "token_array", "token_array", data)]);
    expect(got).toEqual(["xformOp:translate", "xformOp:scale"]);
    expect(got).not.toBe(data);
    expect(readXformOpOrder([])).toEqual([]);
    expect(readXformOpOrder([attr("xformOpOrder", "token_array", "token_array", null)])).toEqual([]);
  });
});

describe("canComposeOrder", () => {
  it("accepts a leading reset token", () => {
    const attrs = [attr("xformOp:translate", "double3", "vec3d", [1, 2, 3])];
    expect(canComposeOrder(["!resetXformStack!", "xformOp:translate"], attrs)).toBeNull();
  });

  it("refuses a mid-stack reset token with the exact message", () => {
    const attrs = [attr("xformOp:translate", "double3", "vec3d", [1, 2, 3])];
    expect(canComposeOrder(["xformOp:translate", "!resetXformStack!"], attrs)).toBe(
      "!resetXformStack! mid-stack is not editable",
    );
  });

  it("refuses an unsupported op by name", () => {
    const attrsWithFlipFloat3 = [attr("xformOp:flip", "float3", "vec3f", [1, 2, 3])];
    const reason = canComposeOrder(["xformOp:flip"], attrsWithFlipFloat3);
    expect(reason).toContain("xformOp:flip");
  });

  it("accepts a readable matrix4d transform", () => {
    const attrsWithMatrix16 = [attr("xformOp:transform", "matrix4d", "matrix4d", IDENTITY)];
    expect(canComposeOrder(["xformOp:transform"], attrsWithMatrix16)).toBeNull();
  });
});

describe("evaluateGizmoGate stack checks", () => {
  function gateDetails(overrides: Record<string, unknown>): PrimDetails {
    return {
      path: "/A",
      is_active: true,
      is_instance: false,
      instance_of: null,
      attributes: [],
      local_transform: IDENTITY,
      world_transform: IDENTITY,
      ...overrides,
    } as unknown as PrimDetails;
  }

  it("refuses a mid-stack reset order with the reset token in the message", () => {
    const order = ["xformOp:translate", "!resetXformStack!", "xformOp:rotateZ"];
    const attrs = [
      attr("xformOpOrder", "token_array", "token_array", order),
      attr("xformOp:translate", "double3", "vec3d", [1, 0, 0]),
      attr("xformOp:rotateZ", "float", "float", 90),
    ];
    const gate = evaluateGizmoGate("/A", gateDetails({ attributes: attrs }));
    expect(gate.attachable).toBe(false);
    expect(gate.message).toContain("!resetXformStack!");
  });

  it("accepts a valid xformOp:transform stack", () => {
    const attrs = [
      attr("xformOpOrder", "token_array", "token_array", ["xformOp:transform"]),
      attr("xformOp:transform", "matrix4d", "matrix4d", IDENTITY),
    ];
    const gate = evaluateGizmoGate("/A", gateDetails({ attributes: attrs }));
    expect(gate).toEqual({ attachable: true, message: null });
  });
});

describe("in-place matrix, orient, and mirror scale authoring", () => {
  it("rewrites pure matrix4d xformOp:transform in place for translate, rotate, and scale without residual", () => {
    const M = new THREE.Matrix4().makeRotationY(0.3).setPosition(1, 2, 3);
    const order = ["xformOp:transform"];
    const attrs = [attr("xformOp:transform", "matrix4d", "matrix4d", M.toArray())];
    const localMatrix = M.toArray() as number[];
    const sheared = M.clone();
    sheared.elements[1] += 0.5;
    const target = sheared.toArray() as number[];
    for (const mode of ["translate", "rotate", "scale"] as const) {
      const res = composeOpUpdate({ mode, order, attrs, localMatrix, targetLocalMatrix: target });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.writes.map((w) => w.name)).toEqual(["xformOp:transform"]);
      expect(res.writes[0].type).toBe("matrix4d");
      expect(matricesClose(res.writes[0].data as number[], target)).toBe(true);
    }

    const rigidTarget = new THREE.Matrix4().makeTranslation(5, 0, 0).multiply(M);
    const fallback = composeOpUpdate({
      mode: "translate",
      order,
      attrs,
      localMatrix,
      targetLocalMatrix: rigidTarget.toArray() as number[],
      preserveRepresentation: false,
    });
    expect(fallback.ok).toBe(true);
    if (!fallback.ok) return;
    expect(fallback.writes.some((w) => w.name === "xformOp:transform")).toBe(false);
    expect(
      matricesClose(recomposedStack(order, attrs, fallback.writes), rigidTarget.toArray() as number[]),
    ).toBe(true);
  });

  it("updates orient in place for orient-only rotate stacks with quaternion sign continuity", () => {
    const unit = Math.SQRT1_2;
    const prevQuat = [unit, unit, 0, 0];
    const order = ["xformOp:orient"];
    const attrs = [attr("xformOp:orient", "quatd", "quatd", prevQuat)];
    const localMatrix = new THREE.Matrix4().makeRotationX(Math.PI / 2).toArray() as number[];
    const targetMatrix = new THREE.Matrix4().makeRotationFromQuaternion(
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), (2 * Math.PI) / 3),
    );
    const target = targetMatrix.toArray() as number[];
    const res = composeOpUpdate({ mode: "rotate", order, attrs, localMatrix, targetLocalMatrix: target });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.writes.some((w) => w.name === "xformOp:orient")).toBe(true);
    expect(res.writes.some((w) => w.name === "xformOp:rotateXYZ")).toBe(false);
    const orientWrite = res.writes.find((w) => w.name === "xformOp:orient");
    expect(orientWrite?.type).toBe("quatd");
    const data = orientWrite?.data as number[];
    expect(data).toHaveLength(4);
    expect(Math.abs(Math.hypot(...data) - 1)).toBeLessThan(1e-6);
    const dot = data[0] * prevQuat[0] + data[1] * prevQuat[1] + data[2] * prevQuat[2] + data[3] * prevQuat[3];
    expect(dot).toBeGreaterThanOrEqual(0);
    expect(matricesClose(recomposedStack(order, attrs, res.writes), target)).toBe(true);

    const translateTarget = new THREE.Matrix4().makeTranslation(3, 0, 0).toArray() as number[];
    const translateRes = composeOpUpdate({
      mode: "translate",
      order,
      attrs,
      localMatrix,
      targetLocalMatrix: translateTarget,
    });
    expect(translateRes.ok).toBe(true);
    if (!translateRes.ok) return;
    expect(translateRes.writes.some((w) => w.name === "xformOp:orient")).toBe(false);
    expect(translateRes.writes.some((w) => w.name === "xformOp:translate")).toBe(true);

    const mixedOrder = ["xformOp:orient", "xformOp:rotateXYZ"];
    const mixedAttrs = [
      attr("xformOp:orient", "quatd", "quatd", prevQuat),
      attr("xformOp:rotateXYZ", "float3", "vec3f", [0, 0, 0]),
    ];
    const mixedLocal = new THREE.Matrix4().makeRotationX(Math.PI / 2).toArray() as number[];
    const mixedTarget = new THREE.Matrix4()
      .makeRotationX(Math.PI / 2)
      .multiply(new THREE.Matrix4().makeRotationZ(Math.PI / 6))
      .toArray() as number[];
    const mixedRes = composeOpUpdate({
      mode: "rotate",
      order: mixedOrder,
      attrs: mixedAttrs,
      localMatrix: mixedLocal,
      targetLocalMatrix: mixedTarget,
    });
    expect(mixedRes.ok).toBe(true);
    if (!mixedRes.ok) return;
    expect(mixedRes.writes.some((w) => w.name === "xformOp:rotateXYZ")).toBe(true);
    expect(mixedRes.writes.some((w) => w.name === "xformOp:orient")).toBe(false);
    expect(matricesClose(recomposedStack(mixedOrder, mixedAttrs, mixedRes.writes), mixedTarget)).toBe(true);
  });

  it("authors mirror scale via sign-aware TRS and refuses shear on TRS stacks with exact message", () => {
    const scaleOrder = ["xformOp:scale"];
    const scaleAttrs = [attr("xformOp:scale", "float3", "vec3f", [1, 1, 1])];
    const mirror = new THREE.Matrix4().makeScale(-2, 1, 1).toArray() as number[];
    const mirrorRes = composeOpUpdate({
      mode: "scale",
      order: scaleOrder,
      attrs: scaleAttrs,
      localMatrix: IDENTITY,
      targetLocalMatrix: mirror,
    });
    expect(mirrorRes.ok).toBe(true);
    if (!mirrorRes.ok) return;
    const scaleWrite = mirrorRes.writes.find((w) => w.name === "xformOp:scale");
    expect(scaleWrite?.data).toEqual([-2, 1, 1]);

    const sheared = IDENTITY.slice();
    sheared[1] = 0.6;
    const shearRes = composeOpUpdate({
      mode: "scale",
      order: scaleOrder,
      attrs: scaleAttrs,
      localMatrix: IDENTITY,
      targetLocalMatrix: sheared,
    });
    expect(shearRes.ok).toBe(false);
    if (shearRes.ok) return;
    expect(shearRes.error).toBe(
      "target linear transform has shear; author xformOp:transform directly or use a pure matrix stack",
    );

    const ambiguousTargets = [
      new THREE.Matrix4().makeScale(-2, -1, -1).toArray() as number[],
      new THREE.Matrix4()
        .makeRotationZ(Math.PI / 4)
        .multiply(new THREE.Matrix4().makeScale(-2, 1, 1))
        .toArray() as number[],
    ];
    for (const targetLocalMatrix of ambiguousTargets) {
      const res = composeOpUpdate({
        mode: "scale",
        order: scaleOrder,
        attrs: scaleAttrs,
        localMatrix: IDENTITY,
        targetLocalMatrix,
      });
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.error).toBe("off-pivot residual is not a pure translation; refusing to author");
    }
  });

  it("negates the emitted orient quaternion for sign continuity when the previous quaternion has opposite sign", () => {
    const prevQuat = [-Math.SQRT1_2, -Math.SQRT1_2, 0, 0];
    const order = ["xformOp:orient"];
    const attrs = [attr("xformOp:orient", "quatd", "quatd", prevQuat)];
    const localMatrix = new THREE.Matrix4().makeRotationX(Math.PI / 2).toArray() as number[];
    const target = new THREE.Matrix4().makeRotationX((2 * Math.PI) / 3).toArray() as number[];
    const res = composeOpUpdate({ mode: "rotate", order, attrs, localMatrix, targetLocalMatrix: target });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.writes.map((w) => w.name)).toEqual(["xformOp:orient"]);
    const data = res.writes[0].data as number[];
    expect(data).toHaveLength(4);
    expect(data[0]).toBeLessThan(0);
    const dot = data[0] * prevQuat[0] + data[1] * prevQuat[1] + data[2] * prevQuat[2] + data[3] * prevQuat[3];
    expect(dot).toBeGreaterThan(0);
  });

  it("authors mirror scale on each axis with non-uniform magnitudes", () => {
    const scaleOrder = ["xformOp:scale"];
    const scaleAttrs = [attr("xformOp:scale", "float3", "vec3f", [1, 1, 1])];
    const cases: [number[], number[]][] = [
      [new THREE.Matrix4().makeScale(-2, 3, 4).toArray() as number[], [-2, 3, 4]],
      [new THREE.Matrix4().makeScale(3, -2, 5).toArray() as number[], [3, -2, 5]],
      [new THREE.Matrix4().makeScale(1, 1, -2).toArray() as number[], [1, 1, -2]],
    ];
    for (const [targetLocalMatrix, expected] of cases) {
      const res = composeOpUpdate({
        mode: "scale",
        order: scaleOrder,
        attrs: scaleAttrs,
        localMatrix: IDENTITY,
        targetLocalMatrix,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const scaleWrite = res.writes.find((w) => w.name === "xformOp:scale");
      expect(scaleWrite?.data).toEqual(expected);
    }
  });

  it("applies 3e-3 final recomposition tolerance to half3 targets while float3 refuses and pre-check stays 1e-6", () => {
    const order = ["xformOp:scale"];
    const base = new THREE.Matrix4().makeScale(1.2, 0.8, 1.5).toArray() as number[];
    // Perturbing the homogeneous w entry survives the translate residual
    // (linear discrepancies get absorbed there) so the final tolerance runs.
    const target = [...base];
    target[15] += 0.0002;

    const halfRes = composeOpUpdate({
      mode: "scale",
      order,
      attrs: [attr("xformOp:scale", "half3", "half3", [1.2, 0.8, 1.5])],
      localMatrix: base,
      targetLocalMatrix: target,
    });
    expect(halfRes.ok).toBe(true);
    if (!halfRes.ok) return;
    const halfWrite = halfRes.writes.find((x) => x.name === "xformOp:scale");
    expect(halfWrite?.type).toBe("half3");
    expect(halfWrite?.data).toEqual([1.2, 0.8, 1.5]);

    const floatRes = composeOpUpdate({
      mode: "scale",
      order,
      attrs: [attr("xformOp:scale", "float3", "float3", [1.2, 0.8, 1.5])],
      localMatrix: base,
      targetLocalMatrix: target,
    });
    expect(floatRes.ok).toBe(false);
    if (floatRes.ok) return;
    expect(floatRes.error).toBe("emitted writes disagree with the target transform; refusing to author");

    const preBad = [...base];
    preBad[13] += 2e-4;
    const preRes = composeOpUpdate({
      mode: "scale",
      order,
      attrs: [attr("xformOp:scale", "half3", "half3", [1.2, 0.8, 1.5])],
      localMatrix: preBad,
      targetLocalMatrix: target,
    });
    expect(preRes.ok).toBe(false);
    if (preRes.ok) return;
    expect(preRes.error).toBe("composed ops disagree with the stage transform; refusing to author");
  });

  it("applies 3e-3 final recomposition tolerance to quath targets while quatd refuses", () => {
    const order = ["xformOp:orient"];
    const local = new THREE.Matrix4().makeRotationZ(0.2).toArray() as number[];
    // The homogeneous w perturbation reaches the final guard, not the residual.
    const target = [...local];
    target[15] += 0.0005;
    const quat = [Math.cos(0.1), 0, 0, Math.sin(0.1)];

    const quathRes = composeOpUpdate({
      mode: "rotate",
      order,
      attrs: [attr("xformOp:orient", "quath", "quath", quat)],
      localMatrix: local,
      targetLocalMatrix: target,
    });
    expect(quathRes.ok).toBe(true);
    if (!quathRes.ok) return;
    const orientWrite = quathRes.writes.find((x) => x.name === "xformOp:orient");
    expect(orientWrite?.type).toBe("quath");
    expect((orientWrite?.data as number[]).length).toBe(4);

    const quatdRes = composeOpUpdate({
      mode: "rotate",
      order,
      attrs: [attr("xformOp:orient", "quatd", "quatd", quat)],
      localMatrix: local,
      targetLocalMatrix: target,
    });
    expect(quatdRes.ok).toBe(false);
    if (quatdRes.ok) return;
    expect(quatdRes.error).toBe("emitted writes disagree with the target transform; refusing to author");
  });
});

describe("transformWriteTime", () => {
  it.each([
    [false, 24, "auto", null],
    [true, 24, "auto", 24],
    [false, 24, "playhead", 24],
    [true, 24, "default", null],
    [true, NaN, "playhead", 0],
  ] as [boolean, number, TransformWriteTiming, number | null][])(
    "hasAnimated=%s playhead=%s timing=%s -> %s",
    (hasAnimated, playheadTime, timing, expected) => {
      expect(transformWriteTime(hasAnimated, playheadTime, timing)).toBe(expected);
    },
  );
});

describe("resetTransformWrites", () => {
  it("resets translate, rotateXYZ and scale in xformOpOrder order", () => {
    const attrs = [
      attr("xformOpOrder", "token[]", "token_array", [
        "xformOp:scale",
        "xformOp:rotateXYZ",
        "xformOp:translate",
      ]),
      attr("xformOp:translate", "double3", "vec3d", [5, 6, 7]),
      attr("xformOp:rotateXYZ", "float3", "vec3f", [10, 20, 30]),
      attr("xformOp:scale", "float3", "vec3f", [2, 2, 2]),
    ];

    expect(resetTransformWrites(attrs)).toEqual([
      { name: "xformOp:scale", type: "float3", data: [1, 1, 1] },
      { name: "xformOp:rotateXYZ", type: "float3", data: [0, 0, 0] },
      { name: "xformOp:translate", type: "double3", data: [0, 0, 0] },
    ]);
  });

  it("emits only ops present in the order with a supported vec3 type", () => {
    const attrs = [
      attr("xformOpOrder", "token[]", "token_array", ["xformOp:scale", "xformOp:translate"]),
      attr("xformOp:translate", "double3", "vec3d", [5, 6, 7]),
      attr("xformOp:rotateXYZ", "float3", "vec3f", [10, 20, 30]),
      attr("xformOp:scale", "float3", "vec3f", [2, 2, 2]),
    ];

    expect(resetTransformWrites(attrs)).toEqual([
      { name: "xformOp:scale", type: "float3", data: [1, 1, 1] },
      { name: "xformOp:translate", type: "double3", data: [0, 0, 0] },
    ]);

    const unsupported = [
      attr("xformOpOrder", "token[]", "token_array", ["xformOp:translate", "xformOp:scale"]),
      attr("xformOp:translate", "matrix4d", "matrix4d", IDENTITY),
      attr("xformOp:scale", "half3", "vec3h", [2, 2, 2]),
    ];
    expect(resetTransformWrites(unsupported)).toEqual([
      { name: "xformOp:scale", type: "half3", data: [1, 1, 1] },
    ]);
  });

  it("returns no writes for a pure transform stack or an empty order", () => {
    const transformStack = [
      attr("xformOpOrder", "token[]", "token_array", ["xformOp:transform"]),
      attr("xformOp:transform", "matrix4d", "matrix4d", IDENTITY),
    ];
    expect(resetTransformWrites(transformStack)).toEqual([]);
    expect(resetTransformWrites([])).toEqual([]);
  });
});

describe("clearTransformWrites", () => {
  it("dedupes xformOp entries in order and appends xformOpOrder", () => {
    const attrs = [
      attr("xformOpOrder", "token[]", "token_array", [
        "!resetXformStack!",
        "xformOp:translate",
        "xformOp:translate",
        "xformOp:scale",
      ]),
      attr("xformOp:translate", "double3", "vec3d", [5, 6, 7]),
      attr("xformOp:scale", "float3", "vec3f", [2, 2, 2]),
    ];

    expect(clearTransformWrites(attrs)).toEqual({
      writes: [],
      clearNames: ["xformOp:translate", "xformOp:scale", "xformOpOrder"],
    });
  });

  it("returns empty clearNames without an xformOpOrder attribute", () => {
    expect(clearTransformWrites([])).toEqual({ writes: [], clearNames: [] });
  });
});

describe("pivot invariance", () => {
  it("recomposes a 90 degree rotation about a custom pivot", () => {
    const pivot = computePivotWorld("custom", [], [10, 0, 0], null);
    const local = translation(5, 0, 0);
    const targetWorld = translation(pivot[0], pivot[1], pivot[2])
      .multiply(rotZ(90))
      .multiply(translation(-pivot[0], -pivot[1], -pivot[2]))
      .multiply(local);
    const result = composeOpUpdate({
      mode: "rotate",
      order: ["xformOp:translate"],
      attrs: [attr("xformOp:translate", "double3", "vec3d", [5, 0, 0])],
      localMatrix: local.toArray() as number[],
      targetLocalMatrix: targetWorld.toArray() as number[],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const got = recomposed(result);
    expect(matricesClose(got, targetWorld.toArray() as number[])).toBe(true);
    expect(got[12]).toBeCloseTo(10, 6);
    expect(got[13]).toBeCloseTo(-5, 6);
    expect(got[14]).toBeCloseTo(0, 6);
  });

  it("recomposes a 2x scale about a custom pivot", () => {
    const pivot = computePivotWorld("custom", [], [10, 0, 0], null);
    const local = translation(5, 0, 0);
    const targetWorld = translation(pivot[0], pivot[1], pivot[2])
      .multiply(scaleOf(2, 2, 2))
      .multiply(translation(-pivot[0], -pivot[1], -pivot[2]))
      .multiply(local);
    const result = composeOpUpdate({
      mode: "scale",
      order: ["xformOp:translate"],
      attrs: [attr("xformOp:translate", "double3", "vec3d", [5, 0, 0])],
      localMatrix: local.toArray() as number[],
      targetLocalMatrix: targetWorld.toArray() as number[],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const got = recomposed(result);
    expect(matricesClose(got, targetWorld.toArray() as number[])).toBe(true);
    expect(got[12]).toBeCloseTo(0, 6);
    expect(got[13]).toBeCloseTo(0, 6);
    expect(got[14]).toBeCloseTo(0, 6);
  });
});

import { defaultPreservingWrites } from "./xformOps";

describe("defaultPreservingWrites", () => {
  const opWrite = (name: string, type: string, data: number[] | string[]): OpWrite => ({
    name,
    type,
    data,
  });

  function defaultDetails(attrs: AttributeInfo[]): PrimDetails {
    return {
      path: "/Scene/Prim",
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
      local_transform: IDENTITY,
      world_transform: IDENTITY,
    };
  }

  it("returns the computed writes unchanged when opTime or defaults are null", () => {
    const computed = [opWrite("xformOp:translate", "double3", [4, 5, 6])];
    expect(defaultPreservingWrites(computed, defaultDetails([]), null)).toEqual(computed);
    expect(defaultPreservingWrites(computed, null, 12)).toEqual(computed);
  });

  it("prepends the default value at the default time before the sample", () => {
    const computed = [
      opWrite("xformOp:translate", "double3", [4, 5, 6]),
      opWrite("xformOpOrder", "token_array", ["xformOp:translate"]),
    ];
    const defaults = defaultDetails([attr("xformOp:translate", "double3", "double3", [1, 2, 3])]);

    expect(defaultPreservingWrites(computed, defaults, 12)).toEqual([
      { name: "xformOp:translate", type: "double3", data: [1, 2, 3], time: null },
      { name: "xformOp:translate", type: "double3", data: [4, 5, 6], time: 12 },
      { name: "xformOpOrder", type: "token_array", data: ["xformOp:translate"], time: null },
    ]);
  });

  it("emits only the sample when the op has no default value", () => {
    const computed = [opWrite("xformOp:translate", "double3", [4, 5, 6])];
    const defaults = defaultDetails([attr("xformOp:translate", "double3", "vec3d", null)]);
    expect(defaultPreservingWrites(computed, defaults, 12)).toEqual([
      { name: "xformOp:translate", type: "double3", data: [4, 5, 6], time: 12 },
    ]);
  });

  it("emits only the sample when the default type differs from the write type", () => {
    const computed = [opWrite("xformOp:translate", "double3", [4, 5, 6])];
    const defaults = defaultDetails([attr("xformOp:translate", "float3", "float3", [1, 2, 3])]);
    expect(defaultPreservingWrites(computed, defaults, 12)).toEqual([
      { name: "xformOp:translate", type: "double3", data: [4, 5, 6], time: 12 },
    ]);
  });

  it("does not mutate the input writes", () => {
    const computed = [
      opWrite("xformOp:translate", "double3", [4, 5, 6]),
      opWrite("xformOpOrder", "token_array", ["xformOp:translate"]),
    ];
    const defaults = defaultDetails([attr("xformOp:translate", "double3", "double3", [1, 2, 3])]);

    defaultPreservingWrites(computed, defaults, 12);

    expect(computed).toEqual([
      { name: "xformOp:translate", type: "double3", data: [4, 5, 6] },
      { name: "xformOpOrder", type: "token_array", data: ["xformOp:translate"] },
    ]);
  });
});

describe("composeOuterOffsetWrites", () => {
  const OUTER_OP = "xformOp:transform:gizmo";
  const PYRAMID_ORDER = ["xformOp:transform", "xformOp:transform:xform1", "xformOp:transform:xform2"];
  const M_TRANSFORM = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -52, 1];
  const X2 = [
    0.06966087492121589, -0.0036507717575346233, -0.9975640502598242, 0, -0.13008288401132428,
    0.9914216285750531, -0.012712107649239936, 0, 0.9890529843201056, 0.1306515451847543, 0.06858839514326774,
    0, 0, 0, 0, 1,
  ];
  // Sampled frames of xformOp:transform:xform1 from the spinning pyramid asset.
  const X1_AT: Record<number, number[]> = {
    30: [
      0.5824776968678022, 0, -0.8128466845916152, 0, 0, 1, 0, 0, 0.8128466845916152, 0, 0.5824776968678022, 0,
      0, 0, 0, 1,
    ],
    45: [
      0.1305261922200517, 0, -0.9914448613738104, 0, 0, 1, 0, 0, 0.9914448613738104, 0, 0.1305261922200517, 0,
      0, 0, 0, 1,
    ],
    60: [
      -0.3522500479212335, 0, -0.9359059267573258, 0, 0, 1, 0, 0, 0.9359059267573258, 0, -0.3522500479212335,
      0, 0, 0, 0, 1,
    ],
    80: [
      -0.8492021815265788, 0, -0.5280678506503681, 0, 0, 1, 0, 0, 0.5280678506503681, 0, -0.8492021815265788,
      0, 0, 0, 0, 1,
    ],
    90: [
      -0.9738769792773336, 0, -0.22707626303437328, 0, 0, 1, 0, 0, 0.22707626303437328, 0,
      -0.9738769792773336, 0, 0, 0, 0, 1,
    ],
    120: [
      -0.7298640726978356, 0, 0.6835923020228714, 0, 0, 1, 0, 0, -0.6835923020228714, 0, -0.7298640726978356,
      0, 0, 0, 0, 1,
    ],
    150: [
      0.1628954733945886, 0, 0.986643332084879, 0, 0, 1, 0, 0, -0.986643332084879, 0, 0.1628954733945886, 0,
      0, 0, 0, 1,
    ],
  };

  function matrixAttr(name: string, data: number[]): AttributeInfo {
    return attr(name, "matrix4d", "matrix4d", data);
  }

  function pyramidAttrs(x1: number[], extra: AttributeInfo[] = []): AttributeInfo[] {
    return [
      attr("xformOpOrder", "token[]", "token_array", PYRAMID_ORDER),
      matrixAttr("xformOp:transform", M_TRANSFORM),
      matrixAttr("xformOp:transform:xform1", x1),
      matrixAttr("xformOp:transform:xform2", X2),
      ...extra,
    ];
  }

  function pyramidStack(x1: number[]): THREE.Matrix4 {
    return new THREE.Matrix4()
      .fromArray(M_TRANSFORM)
      .multiply(new THREE.Matrix4().fromArray(x1))
      .multiply(new THREE.Matrix4().fromArray(X2));
  }

  // Recomposes the stack after applying the emitted writes, with xform1
  // evaluated at the requested frame (the only animated op in the stack).
  function composeAt(
    writes: OpWrite[],
    baseAttrs: AttributeInfo[],
    baseOrder: string[],
    x1AtTime: number[],
  ): THREE.Matrix4 {
    const order = (writes.find((w) => w.name === "xformOpOrder")?.data as string[] | undefined) ?? baseOrder;
    const values = new Map<string, number[]>();
    for (const a of baseAttrs) values.set(a.name, a.value.data as number[]);
    for (const w of writes) if (w.name !== "xformOpOrder") values.set(w.name, w.data as number[]);
    values.set("xformOp:transform:xform1", x1AtTime);
    const out = new THREE.Matrix4();
    for (const entry of order) {
      if (entry === "!resetXformStack!") continue;
      out.multiply(new THREE.Matrix4().fromArray(values.get(entry)!));
    }
    return out;
  }

  function expectMatrixClose(actual: THREE.Matrix4, expected: THREE.Matrix4, tolerance = 1e-5): void {
    const a = actual.toArray();
    const e = expected.toArray();
    for (let i = 0; i < 16; i++) {
      expect(Math.abs(a[i] - e[i])).toBeLessThanOrEqual(tolerance * (1 + Math.abs(e[i])));
    }
  }

  function pivotDrag(pivot: THREE.Vector3, drag: THREE.Matrix4): THREE.Matrix4 {
    return new THREE.Matrix4()
      .makeTranslation(pivot.x, pivot.y, pivot.z)
      .multiply(drag)
      .multiply(new THREE.Matrix4().makeTranslation(-pivot.x, -pivot.y, -pivot.z));
  }

  it("keeps a dragged pyramid at its drop position and spinning on itself at every frame", () => {
    const current = pyramidStack(X1_AT[30]);
    const target = translation(5, 0, 3).multiply(current);
    const attrs = pyramidAttrs(X1_AT[30]);
    const res = composeOuterOffsetWrites({
      order: PYRAMID_ORDER,
      attrs,
      currentLocalMatrix: current.toArray() as number[],
      targetLocalMatrix: target.toArray() as number[],
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.writes.every((w) => w.time === undefined)).toBe(true);
    expect(res.writes.find((w) => w.name === "xformOpOrder")?.data).toEqual([OUTER_OP, ...PYRAMID_ORDER]);
    expect(res.writes.some((w) => w.name === "xformOp:translate")).toBe(false);

    const frames = [30, 60, 90, 150].map((t) => {
      const composed = composeAt(res.writes, attrs, PYRAMID_ORDER, X1_AT[t]);
      expect(composed.elements[12]).toBeCloseTo(5, 5);
      expect(composed.elements[13]).toBeCloseTo(0, 5);
      expect(composed.elements[14]).toBeCloseTo(-49, 5);
      return composed;
    });
    const basis0 = new THREE.Vector3(
      frames[0].elements[0],
      frames[0].elements[4],
      frames[0].elements[8],
    ).normalize();
    const basis1 = new THREE.Vector3(
      frames[1].elements[0],
      frames[1].elements[4],
      frames[1].elements[8],
    ).normalize();
    expect(Math.acos(Math.min(1, Math.max(-1, basis0.dot(basis1))))).toBeGreaterThan(0.5);
  });

  it("lands rotate and scale drags exactly on the paused frame and shifts every frame by the same delta", () => {
    const cases: { pivot: THREE.Vector3; drag: THREE.Matrix4 }[] = [
      {
        pivot: new THREE.Vector3(1, 2, -50),
        drag: new THREE.Matrix4().makeRotationY(rad(55)),
      },
      {
        pivot: new THREE.Vector3(0, 0, -50),
        drag: new THREE.Matrix4().makeScale(1.5, 0.8, 2),
      },
    ];
    for (const { pivot, drag } of cases) {
      const G = pivotDrag(pivot, drag);
      const current = pyramidStack(X1_AT[45]);
      const target = G.clone().multiply(current);
      const attrs = pyramidAttrs(X1_AT[45]);
      const res = composeOuterOffsetWrites({
        order: PYRAMID_ORDER,
        attrs,
        currentLocalMatrix: current.toArray() as number[],
        targetLocalMatrix: target.toArray() as number[],
      });

      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expectMatrixClose(composeAt(res.writes, attrs, PYRAMID_ORDER, X1_AT[45]), target);
      for (const t of [60, 120]) {
        const expected = G.clone().multiply(pyramidStack(X1_AT[t]));
        expectMatrixClose(composeAt(res.writes, attrs, PYRAMID_ORDER, X1_AT[t]), expected);
      }
    }
  });

  it("accumulates repeated drags on one outer op without re-authoring the order", () => {
    const firstCurrent = pyramidStack(X1_AT[30]);
    const firstAttrs = pyramidAttrs(X1_AT[30]);
    const first = composeOuterOffsetWrites({
      order: PYRAMID_ORDER,
      attrs: firstAttrs,
      currentLocalMatrix: firstCurrent.toArray() as number[],
      targetLocalMatrix: translation(5, 0, 3).multiply(firstCurrent).toArray() as number[],
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const outerAfterFirst = first.writes[0].data as number[];
    const orderAfterFirst = first.writes.find((w) => w.name === "xformOpOrder")!.data as string[];

    const secondAttrs = pyramidAttrs(X1_AT[80], [matrixAttr(OUTER_OP, outerAfterFirst)]);
    const prevAt80 = new THREE.Matrix4().fromArray(outerAfterFirst).multiply(pyramidStack(X1_AT[80]));
    const G = pivotDrag(new THREE.Vector3(2, 1, -48), new THREE.Matrix4().makeRotationY(rad(20)));
    const D2 = translation(-2, 1, 4).multiply(G);
    const target2 = D2.clone().multiply(prevAt80);
    const second = composeOuterOffsetWrites({
      order: orderAfterFirst,
      attrs: secondAttrs,
      currentLocalMatrix: prevAt80.toArray() as number[],
      targetLocalMatrix: target2.toArray() as number[],
    });

    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.writes).toHaveLength(1);
    expect(second.writes[0].name).toBe(OUTER_OP);
    expectMatrixClose(composeAt(second.writes, secondAttrs, orderAfterFirst, X1_AT[80]), target2);

    const prevAt120 = new THREE.Matrix4().fromArray(outerAfterFirst).multiply(pyramidStack(X1_AT[120]));
    const expectedAt120 = D2.clone().multiply(prevAt120);
    expectMatrixClose(composeAt(second.writes, secondAttrs, orderAfterFirst, X1_AT[120]), expectedAt120);
  });

  it("keeps a leading reset token first when inserting the outer op", () => {
    const order = ["!resetXformStack!", ...PYRAMID_ORDER];
    const current = pyramidStack(X1_AT[30]);
    const target = translation(4, -3, 2).multiply(current);
    const attrs = pyramidAttrs(X1_AT[30]);
    const res = composeOuterOffsetWrites({
      order,
      attrs,
      currentLocalMatrix: current.toArray() as number[],
      targetLocalMatrix: target.toArray() as number[],
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const newOrder = res.writes.find((w) => w.name === "xformOpOrder")?.data as string[];
    expect(newOrder[0]).toBe("!resetXformStack!");
    expect(newOrder[1]).toBe(OUTER_OP);
    expectMatrixClose(composeAt(res.writes, attrs, order, X1_AT[30]), target);
  });

  it("accepts the outer op once authored", () => {
    const current = pyramidStack(X1_AT[30]);
    const order = [OUTER_OP, ...PYRAMID_ORDER];
    const attrs = pyramidAttrs(X1_AT[30], [matrixAttr(OUTER_OP, IDENTITY)]);
    expect(canComposeOrder(order, attrs)).toBeNull();
  });

  it("refuses a singular current transform, a mid-stack reset token, and a malformed target", () => {
    const attrs = pyramidAttrs(X1_AT[30]);
    const current = pyramidStack(X1_AT[30]);

    const singular = composeOuterOffsetWrites({
      order: PYRAMID_ORDER,
      attrs,
      currentLocalMatrix: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
      targetLocalMatrix: current.toArray() as number[],
    });
    expect(singular.ok).toBe(false);

    const midReset = composeOuterOffsetWrites({
      order: [
        "xformOp:transform",
        "!resetXformStack!",
        "xformOp:transform:xform1",
        "xformOp:transform:xform2",
      ],
      attrs,
      currentLocalMatrix: current.toArray() as number[],
      targetLocalMatrix: current.toArray() as number[],
    });
    expect(midReset.ok).toBe(false);

    const shortTarget = composeOuterOffsetWrites({
      order: PYRAMID_ORDER,
      attrs,
      currentLocalMatrix: current.toArray() as number[],
      targetLocalMatrix: current.toArray().slice(0, 15) as number[],
    });
    expect(shortTarget.ok).toBe(false);
  });

  function withWriteData(attrs: AttributeInfo[], name: string, data: number[]): AttributeInfo[] {
    const found = attrs.find((a) => a.name === name);
    const typeName = found?.type_name ?? "matrix4d";
    const valueType = found?.value.type ?? "matrix4d";
    const replaced = attrs.map((a) => (a.name === name ? attr(name, typeName, valueType, data) : a));
    if (found) return replaced;
    return [...replaced, attr(name, typeName, valueType, data)];
  }

  function attrsAfterWrites(attrs: AttributeInfo[], writes: OpWrite[]): AttributeInfo[] {
    let out = attrs;
    for (const w of writes) {
      if (w.name === "xformOpOrder") continue;
      const found = out.find((a) => a.name === w.name);
      const typeName = found?.type_name ?? w.type;
      const valueType = found?.value.type ?? (w.type === "double3" ? "vec3d" : w.type);
      out = found
        ? out.map((a) => (a.name === w.name ? attr(w.name, typeName, valueType, w.data) : a))
        : [...out, attr(w.name, typeName, valueType, w.data)];
    }
    return out;
  }

  function stackMatrix(order: string[], attrs: AttributeInfo[]): THREE.Matrix4 {
    const out = new THREE.Matrix4();
    for (const entry of order) {
      if (entry === "!resetXformStack!") continue;
      const a = attrs.find((x) => x.name === entry)!;
      const data = a.value.data as number[];
      out.multiply(
        a.type_name === "matrix4d" ? new THREE.Matrix4().fromArray(data) : writeMatrix(entry, data),
      );
    }
    return out;
  }

  it("normalizes an outer op displaced behind a created translate on the next drag", () => {
    const paused = pyramidStack(X1_AT[30]);
    const first = composeOuterOffsetWrites({
      order: PYRAMID_ORDER,
      attrs: pyramidAttrs(X1_AT[30]),
      currentLocalMatrix: paused.toArray() as number[],
      targetLocalMatrix: translation(5, 0, 3).multiply(paused).toArray() as number[],
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const outerValue = first.writes[0].data as number[];
    const order = first.writes.find((w) => w.name === "xformOpOrder")!.data as string[];
    const attrs = pyramidAttrs(X1_AT[30], [matrixAttr(OUTER_OP, outerValue)]);
    const current = new THREE.Matrix4().fromArray(outerValue).multiply(paused);

    const rotateTarget = pivotDrag(
      new THREE.Vector3(1, 2, -50),
      new THREE.Matrix4().makeRotationY(rad(55)),
    ).multiply(current);
    const rotate = composeOpUpdate({
      mode: "rotate",
      order,
      attrs,
      localMatrix: current.toArray() as number[],
      targetLocalMatrix: rotateTarget.toArray() as number[],
    });
    expect(rotate.ok).toBe(true);
    if (!rotate.ok) return;
    const legacyOrder =
      (rotate.writes.find((w) => w.name === "xformOpOrder")?.data as string[] | undefined) ?? order;
    expect(legacyOrder.indexOf(OUTER_OP)).toBeGreaterThan(0);
    const legacyAttrs = attrsAfterWrites(attrs, rotate.writes);
    const legacyCurrent = stackMatrix(legacyOrder, legacyAttrs);
    expectMatrixClose(legacyCurrent, rotateTarget);

    const target2 = translation(2, -1, 6)
      .multiply(pivotDrag(new THREE.Vector3(0.5, 1, -49), new THREE.Matrix4().makeRotationY(rad(30))))
      .multiply(legacyCurrent);
    const res = composeOuterOffsetWrites({
      order: legacyOrder,
      attrs: legacyAttrs,
      currentLocalMatrix: legacyCurrent.toArray() as number[],
      targetLocalMatrix: target2.toArray() as number[],
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const newOrder = res.writes.find((w) => w.name === "xformOpOrder")?.data as string[];
    expect(newOrder[0]).toBe(OUTER_OP);
    expect(newOrder[1]).toBe("xformOp:translate");
    expect(newOrder.filter((e) => e === OUTER_OP)).toHaveLength(1);
    expect(newOrder.filter((e) => e === "xformOp:translate")).toHaveLength(1);
    const updatedAttrs = withWriteData(legacyAttrs, OUTER_OP, res.writes[0].data as number[]);
    const recomposed = stackMatrix(newOrder, updatedAttrs);
    expect(matricesClose(recomposed.toArray() as number[], target2.toArray() as number[])).toBe(true);
    const diff = Math.max(
      ...recomposed.toArray().map((v, i) => Math.abs(v - (target2.toArray() as number[])[i])),
    );
    expect(diff).toBeLessThan(1e-4);
  });

  it("normalizes an outer op after a reset token and removes repeated outer entries", () => {
    const order = ["!resetXformStack!", "xformOp:transform", OUTER_OP, OUTER_OP];
    const attrs = [
      attr("xformOpOrder", "token[]", "token_array", order),
      matrixAttr("xformOp:transform", M_TRANSFORM),
      matrixAttr(OUTER_OP, translation(1, 2, 3).toArray() as number[]),
    ];
    const rest = new THREE.Matrix4().fromArray(M_TRANSFORM);
    const target = translation(5, 0, 3).multiply(rest);
    const res = composeOuterOffsetWrites({
      order,
      attrs,
      currentLocalMatrix: translation(7, 0, 0).multiply(rest).toArray() as number[],
      targetLocalMatrix: target.toArray() as number[],
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const newOrder = res.writes.find((w) => w.name === "xformOpOrder")?.data as string[];
    expect(newOrder[0]).toBe("!resetXformStack!");
    expect(newOrder[1]).toBe(OUTER_OP);
    expect(newOrder.filter((e) => e === OUTER_OP)).toHaveLength(1);
    const composed = new THREE.Matrix4().fromArray(res.writes[0].data as number[]).multiply(rest);
    expectMatrixClose(composed, target);
  });

  it("refuses an inverted outer gizmo op spelling", () => {
    const inverted = "!invert!xformOp:transform:gizmo";
    const order = [inverted, "xformOp:transform"];
    const attrs = [
      attr("xformOpOrder", "token[]", "token_array", order),
      matrixAttr("xformOp:transform:gizmo", M_TRANSFORM),
      matrixAttr("xformOp:transform", M_TRANSFORM),
    ];
    const res = composeOuterOffsetWrites({
      order,
      attrs,
      currentLocalMatrix: IDENTITY,
      targetLocalMatrix: IDENTITY,
    });
    expect(res.ok).toBe(false);
  });
});

describe("composeOpUpdate with the outer gizmo op", () => {
  const OUTER_OP = "xformOp:transform:gizmo";

  it.each(["translate", "rotate"] as const)("never rewrites a sole %s outer op in place", (mode) => {
    const outer = translation(5, 0, -49);
    const target = translation(8, 2, -40);
    const attrs = [
      attr("xformOpOrder", "token[]", "token_array", [OUTER_OP]),
      attr(OUTER_OP, "matrix4d", "matrix4d", outer.toArray() as number[]),
    ];
    const res = composeOpUpdate({
      mode,
      order: [OUTER_OP],
      attrs,
      localMatrix: outer.toArray() as number[],
      targetLocalMatrix: target.toArray() as number[],
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.writes.every((w) => w.name !== OUTER_OP)).toBe(true);
    for (const w of res.writes.filter((w) => w.name === "xformOpOrder")) {
      expect(w.data).toContain(OUTER_OP);
    }
    const emitted = res.writes.find((w) => w.name !== "xformOpOrder" && w.name !== OUTER_OP)!;
    const defaults = {
      path: "/Prim",
      attributes: [attr(emitted.name, emitted.type, "vec3d", [0, 0, 0])],
    } as PrimDetails;
    const batch = defaultPreservingWrites(res.writes, defaults, 10);
    expect(batch.every((w) => w.name !== OUTER_OP)).toBe(true);
  });
});
