// composeOpUpdate tests (Phase 3, Task 4): the gizmo's delta -> op math is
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
  composeOpUpdate,
  evaluateGizmoGate,
  matricesClose,
  readXformOpOrder,
  transformWriteTime,
  type OpWrite,
  type TransformWriteTiming,
} from "./xformOps";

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
    // The angles DISCRIMINATE the pairings: with the old coincidental
    // (0, 90, 90) the positional pairing (Z->v0, X->v2) composes the exact
    // same matrix (a cyclic-permutation coincidence), so only distinct
    // angles truly pin the convention — a wrong pairing now composes a
    // different matrix and the divergence guard below refuses.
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
    // Lens 5's worked case: translate (10,0,0) authored, the prim rotated
    // 90° about the anchor (12,1,0) — its origin (10,0,0) must land at
    // (13,-1,0). Pre-fix the rotate branch dropped the pivot translation
    // and the prim jumped back toward its old position.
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
    // Lens 2's case: translate (10,0,0), anchor (10,2,0), Rz90 — the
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
    // The ruling: a prim with NO order reports identity transforms and the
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

  it("disables only genuinely unsupported stacks, instances and inactive prims", () => {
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
    const instance = evaluateGizmoGate(
      "/A",
      details({ is_instance: true, instance_of: "/Proto", local_transform: null }),
    );
    expect(instance.message).toContain("/Proto");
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
  it("solves around matrix4d xformOp:transform via sibling TRS target", () => {
    const M = new THREE.Matrix4().makeRotationX(Math.PI / 2).setPosition(1, 2, 3);
    const order = ["xformOp:transform"];
    const attrs = [attr("xformOp:transform", "matrix4d", "matrix4d", M.toArray())];
    const localMatrix = M.toArray() as number[];
    const target = new THREE.Matrix4().makeTranslation(5, 0, 0).multiply(M);
    const targetLocalMatrix = target.toArray() as number[];
    const res = composeOpUpdate({ mode: "translate", order, attrs, localMatrix, targetLocalMatrix });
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
