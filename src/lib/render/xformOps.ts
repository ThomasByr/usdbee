// Transform-gizmo op math. Pure functions only: given
// the prim's authored xform ops (from get_prim_details) plus the desired
// local matrix after a gizmo drag, compute the single op (and, when the
// op must be created, the xformOpOrder append) to author through the
// set_attribute_value command.
//
// Conventions (see sceneBuilder.ts and values.rs): USD row-major
// row-vector [f64; 16] arrays and three.js Matrix4 store the same 16
// numbers in the same order, and the composed local matrix is the
// LIST-ORDER product of the op matrices in three.js terms (first-listed
// op = most global; reverse-of-list application, mirroring the
// Rust evaluator). The composed product is cross-checked against the
// evaluator's local_matrix and the helper refuses on any disagreement —
// no data beats wrong data.

import * as THREE from "three";
import type { AttributeInfo, PrimDetails } from "../stage/types";

export type GizmoMode = "translate" | "rotate" | "scale";

// One set_attribute_value write: attribute name, wire payload type
// spelling, and data (xyz numbers, or the appended order for token_array).
export interface OpWrite {
  name: string;
  type: string;
  data: number[] | string[];
  time?: number | null;
}

export type ComposeResult = { ok: true; writes: OpWrite[] } | { ok: false; error: string };

export type TransformWriteTiming = "auto" | "default" | "playhead";

export function transformWriteTime(
  hasAnimated: boolean,
  playheadTime: number,
  timing: TransformWriteTiming,
): number | null {
  const playhead = Number.isFinite(playheadTime) ? playheadTime : 0;
  if (timing === "default") return null;
  if (timing === "playhead") return playhead;
  return hasAnimated ? playhead : null;
}

// Author a sampled write without losing the op's default value: the
// default lands at the default time and the new value at opTime.
export function defaultPreservingWrites(
  computedWrites: OpWrite[],
  defaultDetails: PrimDetails | null,
  opTime: number | null,
): OpWrite[] {
  if (opTime === null || defaultDetails === null) return computedWrites;
  const out: OpWrite[] = [];
  for (const w of computedWrites) {
    if (w.name === "xformOpOrder") {
      out.push({ ...w, time: null });
      continue;
    }
    const da = defaultDetails.attributes.find((a) => a.name === w.name);
    if (da && da.type_name === w.type && Array.isArray(da.value.data)) {
      out.push({
        name: w.name,
        type: da.type_name,
        data: da.value.data as number[] | string[],
        time: null,
      });
    }
    out.push({ ...w, time: opTime });
  }
  return out;
}

// The op each gizmo mode authors. Rotations always land in rotateXYZ (XYZ
// Euler, degrees — the USD convention), matching the numeric editor.
export const GIZMO_TARGET_OPS: Record<GizmoMode, string> = {
  translate: "xformOp:translate",
  rotate: "xformOp:rotateXYZ",
  scale: "xformOp:scale",
};

// Declared spellings for ops the gizmo creates (UsdGeomXformable defaults:
// translate double3, rotateXYZ/scale float3).
const CREATED_OP_TYPES: Record<GizmoMode, string> = {
  translate: "double3",
  rotate: "float3",
  scale: "float3",
};

const RESET_TOKEN = "!resetXformStack!";

// The op the interactive gizmo authors on animated stages: one outer
// matrix4d at the front of xformOpOrder, written at the default time so the
// animation keeps running relative to the dragged pose.
const OUTER_GIZMO_OP = "xformOp:transform:gizmo";

// The op kind of one xformOpOrder entry: strips one leading inversion
// flag, refuses residual "!" markers, and takes the segment after
// "xformOp:" up to the first ":". Returns null for unsupported spellings.
export function baseXformOpKind(entry: string): string | null {
  let rest = entry;
  if (rest.startsWith("!invert!")) rest = rest.slice("!invert!".length);
  else if (rest.startsWith("!inverted!")) rest = rest.slice("!inverted!".length);
  if (rest.startsWith("!")) return null;
  if (!rest.startsWith("xformOp:")) return null;
  const kind = rest.slice("xformOp:".length).split(":")[0];
  return kind === "" ? null : kind;
}

// A copy of the prim's authored xformOpOrder tokens (empty when unauthored
// or malformed).
export function readXformOpOrder(attrs: AttributeInfo[]): string[] {
  const a = attrs.find((x) => x.name === "xformOpOrder");
  const data = a?.value.data;
  if (Array.isArray(data) && data.every((el) => typeof el === "string")) {
    return [...data] as string[];
  }
  return [];
}

const RESETTABLE_OPS: Record<string, number[]> = {
  "xformOp:translate": [0, 0, 0],
  "xformOp:rotateXYZ": [0, 0, 0],
  "xformOp:scale": [1, 1, 1],
};
const RESETTABLE_TYPES = ["double3", "float3", "half3"];

// Identity writes for the TRS ops present in xformOpOrder, in order.
export function resetTransformWrites(attrs: AttributeInfo[]): OpWrite[] {
  const writes: OpWrite[] = [];
  const seen = new Set<string>();
  for (const entry of readXformOpOrder(attrs)) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    const data = RESETTABLE_OPS[entry];
    if (!data) continue;
    const attr = attrs.find((a) => a.name === entry);
    if (!attr || !RESETTABLE_TYPES.includes(attr.type_name)) continue;
    writes.push({ name: entry, type: attr.type_name, data: [...data] });
  }
  return writes;
}

// The local xform attributes to clear: every unique xformOp entry in order,
// plus xformOpOrder when authored.
export function clearTransformWrites(attrs: AttributeInfo[]): { writes: OpWrite[]; clearNames: string[] } {
  const clearNames: string[] = [];
  const seen = new Set<string>();
  for (const entry of readXformOpOrder(attrs)) {
    if (!entry.startsWith("xformOp:") || seen.has(entry)) continue;
    seen.add(entry);
    clearNames.push(entry);
  }
  if (!seen.has("xformOpOrder") && attrs.some((a) => a.name === "xformOpOrder")) {
    clearNames.push("xformOpOrder");
  }
  return { writes: [], clearNames };
}

function fail(error: string): { ok: false; error: string } {
  return { ok: false, error };
}

// List-order product (first-listed op most global), three.js terms.
function multiplyAll(mats: THREE.Matrix4[]): THREE.Matrix4 {
  const out = new THREE.Matrix4();
  for (const m of mats) out.multiply(m);
  return out;
}

// True when the matrix is a translation only (identity linear part), so
// the gizmo can absorb it into an xformOp:translate value.
function isPureTranslation(m: THREE.Matrix4): boolean {
  const e = m.elements;
  for (let i = 0; i < 16; i++) {
    if (i === 12 || i === 13 || i === 14 || i === 15) continue;
    const identity = i % 5 === 0 ? 1 : 0;
    if (Math.abs(e[i] - identity) > 1e-6) return false;
  }
  return true;
}

function number3(data: unknown, type: string): [number, number, number] | null {
  if (!Array.isArray(data) || data.length !== 3) return null;
  const out: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const v = data[i];
    if (typeof v !== "number" || !Number.isFinite(v)) return null;
    out[i] = v;
  }
  return out;
}

function axisRotation(axis: "X" | "Y" | "Z", deg: number): THREE.Matrix4 {
  const radians = (deg * Math.PI) / 180;
  switch (axis) {
    case "X":
      return new THREE.Matrix4().makeRotationX(radians);
    case "Y":
      return new THREE.Matrix4().makeRotationY(radians);
    default:
      return new THREE.Matrix4().makeRotationZ(radians);
  }
}

// The three.js matrix of one xformOp entry. `entry` is the raw
// xformOpOrder spelling (may carry an !invert!/!inverted! prefix); the
// op's value comes from the composed attributes. Returns null with a
// readable reason when the op cannot be evaluated exactly.
function opMatrix(entry: string, attrs: AttributeInfo[]): { matrix: THREE.Matrix4 } | { error: string } {
  let name = entry;
  const inverted = name.startsWith("!invert!") || name.startsWith("!inverted!");
  if (inverted) name = name.replace(/^!(invert|inverted)!/, "");
  if (!name.startsWith("xformOp:")) {
    return { error: `unsupported xformOpOrder entry ${entry}` };
  }
  const attr = attrs.find((a) => a.name === name);
  if (!attr || attr.value.data == null) {
    return { error: `no composed value for ${entry}` };
  }
  const base = name.slice("xformOp:".length).split(":")[0];
  const data = attr.value.data;
  let matrix: THREE.Matrix4;
  if (base === "translate" || base === "scale") {
    const vec = number3(data, attr.value.type);
    if (!vec) return { error: `${entry} has no readable vec3 value` };
    matrix =
      base === "translate"
        ? new THREE.Matrix4().makeTranslation(vec[0], vec[1], vec[2])
        : new THREE.Matrix4().makeScale(vec[0], vec[1], vec[2]);
  } else if (base === "rotateX" || base === "rotateY" || base === "rotateZ") {
    if (typeof data !== "number" || !Number.isFinite(data)) {
      return { error: `${entry} has no readable scalar rotation` };
    }
    matrix = axisRotation(base.slice(-1) as "X" | "Y" | "Z", data);
  } else if (/^rotate[XYZ]{3}$/.test(base)) {
    const vec = number3(data, attr.value.type);
    if (!vec) return { error: `${entry} has no readable vec3 value` };
    const letters = base.slice("rotate".length).split("") as [
      "X" | "Y" | "Z",
      "X" | "Y" | "Z",
      "X" | "Y" | "Z",
    ];
    // Mirror the Rust evaluator exactly (values.rs op_transform): each
    // component pairs with its axis by NAME (X->v0, Y->v1, Z->v2 — the USD
    // rotateABC contract, regardless of the op's letter order), and the
    // row-vector product multiplies in letter order with the first-named
    // letter leftmost. Transposed into three.js the LAST-named letter
    // applies first. A wrong mirror would trip the divergence guard below
    // and refuse every non-XYZ stack, so supported stacks stay uneditable.
    const angle = { X: vec[0], Y: vec[1], Z: vec[2] };
    const [A, B, C] = letters;
    matrix = axisRotation(C, angle[C])
      .multiply(axisRotation(B, angle[B]))
      .multiply(axisRotation(A, angle[A]));
  } else if (base === "transform") {
    if (
      !Array.isArray(data) ||
      data.length !== 16 ||
      !data.every((v) => typeof v === "number" && Number.isFinite(v))
    ) {
      return { error: `${entry} has no readable matrix4d value` };
    }
    matrix = new THREE.Matrix4().fromArray(data as number[]);
  } else if (base === "translateX" || base === "translateY" || base === "translateZ") {
    if (typeof data !== "number" || !Number.isFinite(data)) {
      return { error: `${entry} has no readable scalar value` };
    }
    const t = [0, 0, 0];
    t[base === "translateX" ? 0 : base === "translateY" ? 1 : 2] = data;
    matrix = new THREE.Matrix4().makeTranslation(t[0], t[1], t[2]);
  } else if (base === "scaleX" || base === "scaleY" || base === "scaleZ") {
    if (typeof data !== "number" || !Number.isFinite(data)) {
      return { error: `${entry} has no readable scalar value` };
    }
    const s = [1, 1, 1];
    s[base === "scaleX" ? 0 : base === "scaleY" ? 1 : 2] = data;
    matrix = new THREE.Matrix4().makeScale(s[0], s[1], s[2]);
  } else if (base === "orient") {
    if (
      !Array.isArray(data) ||
      data.length !== 4 ||
      !data.every((v) => typeof v === "number" && Number.isFinite(v))
    ) {
      return { error: `${entry} has no readable quat value` };
    }
    const [w, x, y, z] = data as number[];
    const imagLen = Math.hypot(x, y, z);
    if (imagLen <= 1e-10) {
      matrix = new THREE.Matrix4();
    } else {
      const angle = 2 * Math.acos(Math.min(1, Math.max(-1, w)));
      matrix = new THREE.Matrix4().makeRotationAxis(
        new THREE.Vector3(x / imagLen, y / imagLen, z / imagLen),
        angle,
      );
    }
  } else {
    // anything unknown: refuse rather than guess.
    return { error: `gizmo does not support ${entry}` };
  }
  return { matrix: inverted ? matrix.clone().invert() : matrix };
}

function closeWithScale(a: number[], b: number[], tolerance: number): boolean {
  for (let i = 0; i < 16; i++) {
    if (Math.abs(a[i] - b[i]) > tolerance * (1 + Math.abs(b[i]))) return false;
  }
  return true;
}

// Element-wise closeness with a relative tolerance (drag no-ops and
// evaluator agreement both pass through this).
export function matricesClose(a: number[], b: number[]): boolean {
  return closeWithScale(a, b, 1e-6);
}

const SHEAR_ERROR =
  "target linear transform has shear; author xformOp:transform directly or use a pure matrix stack";

// Pure preflight over an authored xformOpOrder: every op must be
// evaluable and a reset token may only appear first (USD ignores nothing
// before it; a mid-stack reset is not something the gizmo can author).
export function canComposeOrder(order: string[], attrs: AttributeInfo[]): string | null {
  for (const [index, entry] of order.entries()) {
    if (entry === RESET_TOKEN) {
      if (index === 0) continue;
      return "!resetXformStack! mid-stack is not editable";
    }
    const built = opMatrix(entry, attrs);
    if ("error" in built) return built.error;
  }
  return null;
}

// The gizmo gate (pure so Vitest can pin it): a gizmo needs a world
// matrix to anchor to and a local stack it can author into. Instance
// proxies and stacks the Rust evaluator refuses (None transforms:
// unsupported ops, an unevaluable ancestor somewhere in the chain)
// disable it with a readable status — no data beats wrong data. Native
// instance roots stay editable. A prim with no authored xformOpOrder
// reports identity transforms and stays EDITABLE: the create-op path
// authors both the op and the order from scratch.
export function evaluateGizmoGate(
  selectedPath: string | null,
  details: PrimDetails | null,
): { attachable: boolean; message: string | null } {
  if (!selectedPath || !details) return { attachable: false, message: null };
  // Details lag a selection change (the fetch keeps the old payload on
  // screen), so a mismatched path must not attach the gizmo at the old
  // prim's pose.
  if (details.path !== selectedPath) return { attachable: false, message: null };
  if (!details.is_active) {
    return {
      attachable: false,
      message: "prim is inactive; reactivate it before editing",
    };
  }
  if (details.is_instance_proxy === true) {
    return {
      attachable: false,
      message: "inside a shared instance — transform the instance root or edit its prototype",
    };
  }
  if (!details.local_transform || !details.world_transform) {
    return {
      attachable: false,
      message: "transform stack not editable (unsupported op in this prim or an ancestor)",
    };
  }
  const attrs = Array.isArray(details.attributes) ? details.attributes : [];
  const reason = canComposeOrder(readXformOpOrder(attrs), attrs);
  return reason !== null ? { attachable: false, message: reason } : { attachable: true, message: null };
}

// The op the gizmo flow must author for one drag. `targetLocalMatrix` is
// the desired composed local transform after the drag (the caller derives
// it from the gizmo proxy's world matrices — the parent/world chain
// cancels out). Existing target op: the value is recomputed in place.
// Missing target op: created with the UsdGeom default spelling and
// appended at the END of xformOpOrder (most-local position). A prim with
// NO authored xformOpOrder (empty
// `order`, identity `localMatrix`) goes through the same create-op path
// and authors the order from scratch as `[<op>]`.
export function composeOpUpdate(input: {
  mode: GizmoMode;
  order: string[];
  attrs: AttributeInfo[];
  localMatrix: number[];
  targetLocalMatrix: number[];
  preserveRepresentation?: boolean;
}): ComposeResult {
  const preserve = input.preserveRepresentation !== false;
  const ops: THREE.Matrix4[] = [];
  for (const [index, entry] of input.order.entries()) {
    if (entry === RESET_TOKEN) {
      // USD only defines the reset token first; anywhere else the helper
      // would have to discard earlier ops, so refuse the edit.
      if (index > 0) return fail("!resetXformStack! mid-stack is not editable");
      continue;
    }
    const built = opMatrix(entry, input.attrs);
    if ("error" in built) return fail(built.error);
    ops.push(built.matrix);
  }

  const composed = new THREE.Matrix4();
  for (const op of ops) composed.multiply(op);
  if (!matricesClose(composed.toArray() as number[], input.localMatrix)) {
    return fail("composed ops disagree with the stage transform; refusing to author");
  }

  // A pure matrix stack keeps its representation: rewrite the transform op
  // in place (shear and mirror included) instead of decomposing to TRS.
  const active = input.order[0] === RESET_TOKEN ? input.order.slice(1) : input.order;
  if (
    preserve &&
    active.length === 1 &&
    baseXformOpKind(active[0]) === "transform" &&
    !active[0].includes("!") &&
    active[0] !== OUTER_GIZMO_OP
  ) {
    const attr = input.attrs.find((a) => a.name === active[0]);
    if (!attr) return fail(`no composed value for ${active[0]}`);
    return {
      ok: true,
      writes: [
        {
          name: attr.name,
          type: attr.type_name || "matrix4d",
          data: input.targetLocalMatrix.slice(0, 16),
        },
      ],
    };
  }

  // Orient-only stacks authored in Rotate mode update the quaternion in
  // place when no rotate* op owns the rotation.
  let orientTargetName: string | null = null;
  if (preserve && input.mode === "rotate") {
    const hasUninvertedRotate = input.order.some(
      (entry) => !entry.includes("!") && (baseXformOpKind(entry) ?? "").startsWith("rotate"),
    );
    if (!hasUninvertedRotate) {
      const orientEntry = input.order.find((entry) => {
        if (entry.includes("!") || baseXformOpKind(entry) !== "orient") return false;
        const attr = input.attrs.find((a) => a.name === entry);
        return attr !== undefined && ["quatf", "quatd", "quath"].includes(attr.type_name);
      });
      if (orientEntry) orientTargetName = orientEntry;
    }
  }
  const target = orientTargetName ?? GIZMO_TARGET_OPS[input.mode];
  const targetIsOrient = orientTargetName !== null && target === orientTargetName;
  const orderIndex = input.order.indexOf(target);
  const exists = orderIndex !== -1;
  const opIndex = exists
    ? input.order.slice(0, orderIndex).filter((entry) => entry !== RESET_TOKEN).length
    : ops.length;

  // A (ops before the target, most-global side) and B (ops after it).
  const before = new THREE.Matrix4();
  for (let j = 0; j < opIndex; j++) before.multiply(ops[j]);
  const after = new THREE.Matrix4();
  for (let j = opIndex + 1; j < ops.length; j++) after.multiply(ops[j]);
  if (Math.abs(before.determinant()) < 1e-12 || Math.abs(after.determinant()) < 1e-12) {
    return fail("transform stack is singular; cannot author a gizmo edit");
  }

  // Oi' = A^-1 * M' * B^-1 (exact given the desired local matrix).
  const newOp = before
    .clone()
    .invert()
    .multiply(new THREE.Matrix4().fromArray(input.targetLocalMatrix))
    .multiply(after.clone().invert());

  const e = newOp.elements;
  // Snap float noise (6e-17, -0, 119.99999999996) so authored values
  // stay readable.
  const snap = (v: number) => {
    // Normalize -0 and genuine float noise only — a small-but-real
    // component (0.23) is NOT zero and must survive authoring.
    if (Math.abs(v) < 1e-9) return 0;
    const near = Math.round(v);
    return Math.abs(v - near) < 1e-9 ? near : v;
  };
  let data: number[];
  if (targetIsOrient) {
    const eT = input.targetLocalMatrix;
    const c0 = new THREE.Vector3(eT[0], eT[1], eT[2]);
    const c1 = new THREE.Vector3(eT[4], eT[5], eT[6]);
    const c2 = new THREE.Vector3(eT[8], eT[9], eT[10]);
    const l0 = c0.length();
    const l1 = c1.length();
    const l2 = c2.length();
    if (l0 < 1e-12 || l1 < 1e-12 || l2 < 1e-12) return fail("op value collapsed; refusing");
    const u0 = c0.divideScalar(l0);
    const u1 = c1.divideScalar(l1);
    const u2 = c2.divideScalar(l2);
    if (Math.abs(u0.dot(u1)) > 1e-3 || Math.abs(u0.dot(u2)) > 1e-3 || Math.abs(u1.dot(u2)) > 1e-3) {
      return fail(SHEAR_ERROR);
    }
    const rotM = new THREE.Matrix4().makeBasis(u0, u1, u2);
    const q = new THREE.Quaternion().setFromRotationMatrix(rotM).normalize();
    const prevQ = input.attrs.find((x) => x.name === target)?.value.data;
    if (
      Array.isArray(prevQ) &&
      prevQ.length === 4 &&
      prevQ.every((v) => typeof v === "number" && Number.isFinite(v))
    ) {
      const prev = prevQ as number[];
      if (q.w * prev[0] + q.x * prev[1] + q.y * prev[2] + q.z * prev[3] < 0) {
        q.set(-q.x, -q.y, -q.z, -q.w);
      }
    }
    data = [q.w, q.x, q.y, q.z];
  } else if (input.mode === "translate") {
    // shortcut: residual rotation/scale from a mixed stack is dropped —
    // only the translation component of the recomputed op is authored.
    data = [e[12], e[13], e[14]];
  } else if (input.mode === "scale") {
    const l0 = Math.hypot(e[0], e[1], e[2]);
    const l1 = Math.hypot(e[4], e[5], e[6]);
    const l2 = Math.hypot(e[8], e[9], e[10]);
    if (l0 < 1e-12 || l1 < 1e-12 || l2 < 1e-12) return fail("op value collapsed; refusing");
    const u0 = [e[0] / l0, e[1] / l0, e[2] / l0];
    const u1 = [e[4] / l1, e[5] / l1, e[6] / l1];
    const u2 = [e[8] / l2, e[9] / l2, e[10] / l2];
    const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    if (Math.abs(dot(u0, u1)) > 1e-4 || Math.abs(dot(u0, u2)) > 1e-4 || Math.abs(dot(u1, u2)) > 1e-4) {
      return fail(SHEAR_ERROR);
    }
    const det3 =
      e[0] * (e[5] * e[10] - e[9] * e[6]) -
      e[4] * (e[1] * e[10] - e[9] * e[2]) +
      e[8] * (e[1] * e[6] - e[5] * e[2]);
    let s = [l0, l1, l2];
    if (det3 < 0) {
      // A mirror needs one negative scale axis: pick the negation whose
      // signed values best match the slot matrix's own linear diagonal.
      const diag = [e[0], e[5], e[10]];
      let best = s;
      let bestErr = Infinity;
      for (let axis = 0; axis < 3; axis++) {
        const cand = [...s];
        cand[axis] = -cand[axis];
        const err = (cand[0] - diag[0]) ** 2 + (cand[1] - diag[1]) ** 2 + (cand[2] - diag[2]) ** 2;
        if (err < bestErr) {
          bestErr = err;
          best = cand;
        }
      }
      s = best;
    }
    data = s;
  } else {
    // Euler extraction from the normalized basis; the pivot residual is
    // handled below (a sheared stack cannot be captured by rotateXYZ and
    // refuses there instead of silently losing its shear).
    const c0 = Math.hypot(e[0], e[1], e[2]);
    const c1 = Math.hypot(e[4], e[5], e[6]);
    const c2 = Math.hypot(e[8], e[9], e[10]);
    if (c0 < 1e-12 || c1 < 1e-12 || c2 < 1e-12) return fail("rotation collapsed; refusing");
    // Solve R = Rz(c)·Ry(b)·Rx(a) from the normalized basis (three.js
    // stores columns: elements[c*4+r] = R[r][c]).
    const r20 = e[2] / c0;
    let a: number, b: number, c: number;
    if (Math.abs(r20) < 1 - 1e-6) {
      b = Math.asin(-r20);
      c = Math.atan2(e[1] / c0, e[0] / c0);
      a = Math.atan2(e[6] / c1, e[10] / c2);
    } else {
      // Gimbal lock: pin a = 0, solve c from the remaining pair.
      b = r20 < 0 ? Math.PI / 2 : -Math.PI / 2;
      a = 0;
      c = r20 < 0 ? -Math.atan2(e[4] / c1, e[5] / c1) : Math.atan2(-e[4] / c1, e[5] / c1);
    }
    data = [(a * 180) / Math.PI, (b * 180) / Math.PI, (c * 180) / Math.PI];
  }
  data = data.map(snap);

  let type: string;
  if (exists) {
    const attr = input.attrs.find((x) => x.name === target);
    type =
      attr && attr.type_name ? attr.type_name : attr && attr.value.type === "vec3d" ? "double3" : "float3";
  } else {
    type = CREATED_OP_TYPES[input.mode];
  }

  const writes: OpWrite[] = [{ name: target, type, data }];
  // The order the emitted writes leave behind (the created target op is
  // appended most-local).
  let finalOrder = exists ? input.order : [...input.order, target];

  if (input.mode !== "translate") {
    // The authored value reproduces only the mode op's own matrix, but the
    // recomputed newOp is exact: an off-origin drag leaves a pivot
    // translation in it. Absorb that residual into the stack's
    // xformOp:translate (created most-global when absent) so the emitted
    // writes recompose to exactly targetLocalMatrix; refuse when the
    // residual is not a pure translation (shear/rotation residue) — no
    // data beats wrong data.
    const modeOp = targetIsOrient
      ? new THREE.Matrix4().makeRotationFromQuaternion(
          new THREE.Quaternion(data[1], data[2], data[3], data[0]),
        )
      : input.mode === "scale"
        ? new THREE.Matrix4().makeScale(data[0], data[1], data[2])
        : axisRotation("Z", data[2])
            .multiply(axisRotation("Y", data[1]))
            .multiply(axisRotation("X", data[0]));
    if (Math.abs(modeOp.determinant()) < 1e-12) return fail("op value collapsed; refusing");
    const opsWithMode = ops.map((m) => m.clone());
    if (exists) opsWithMode[opIndex] = modeOp;
    else opsWithMode.push(modeOp);

    let tNew: THREE.Matrix4;
    const translateIndex = finalOrder.indexOf("xformOp:translate");
    if (translateIndex !== -1) {
      // Solve the translate's new value from the invariant: the product
      // around its slot must equal the target local matrix.
      const tOpsIndex = finalOrder.slice(0, translateIndex).filter((entry) => entry !== RESET_TOKEN).length;
      const tBefore = multiplyAll(opsWithMode.slice(0, tOpsIndex));
      const tAfter = multiplyAll(opsWithMode.slice(tOpsIndex + 1));
      if (Math.abs(tBefore.determinant()) < 1e-12 || Math.abs(tAfter.determinant()) < 1e-12) {
        return fail("transform stack is singular; cannot author a gizmo edit");
      }
      tNew = tBefore
        .clone()
        .invert()
        .multiply(new THREE.Matrix4().fromArray(input.targetLocalMatrix))
        .multiply(tAfter.clone().invert());
      if (!isPureTranslation(tNew)) {
        return fail("off-pivot residual is not a pure translation; refusing to author");
      }
      if (!matricesClose(tNew.toArray() as number[], ops[tOpsIndex].toArray() as number[])) {
        const attr = input.attrs.find((x) => x.name === "xformOp:translate");
        writes.push({
          name: "xformOp:translate",
          type:
            attr && attr.type_name
              ? attr.type_name
              : attr && attr.value.type === "vec3d"
                ? "double3"
                : "float3",
          data: [snap(tNew.elements[12]), snap(tNew.elements[13]), snap(tNew.elements[14])],
        });
      }
    } else {
      // No translate op: create one at the FRONT (most-global) so the
      // authored mode value stays valid and only the leading translation
      // carries the pivot residual.
      const rest = multiplyAll(opsWithMode);
      if (Math.abs(rest.determinant()) < 1e-12) {
        return fail("transform stack is singular; cannot author a gizmo edit");
      }
      tNew = new THREE.Matrix4().fromArray(input.targetLocalMatrix).multiply(rest.clone().invert());
      if (!isPureTranslation(tNew)) {
        return fail("off-pivot residual is not a pure translation; refusing to author");
      }
      const tData = [snap(tNew.elements[12]), snap(tNew.elements[13]), snap(tNew.elements[14])];
      if (tData.some((v) => v !== 0)) {
        writes.push({ name: "xformOp:translate", type: "double3", data: tData });
        // Most-global slot — after a leading reset token, whose USD
        // semantics would otherwise ignore everything authored before it.
        const insertAt = finalOrder[0] === RESET_TOKEN ? 1 : 0;
        finalOrder = [...finalOrder.slice(0, insertAt), "xformOp:translate", ...finalOrder.slice(insertAt)];
      }
    }

    // Invariant check, not an assumption: whatever writes were emitted
    // must recompose to the desired local matrix, or refuse.
    const recomposition = new THREE.Matrix4();
    for (const entry of finalOrder) {
      if (entry === RESET_TOKEN) continue;
      let m: THREE.Matrix4;
      if (entry === target) m = modeOp;
      else if (entry === "xformOp:translate" && writes.some((w) => w.name === "xformOp:translate")) m = tNew;
      else {
        const built = opMatrix(entry, input.attrs);
        if ("error" in built) return fail(built.error);
        m = built.matrix;
      }
      recomposition.multiply(m);
    }
    const targetAttr = exists ? input.attrs.find((x) => x.name === target) : undefined;
    const targetHalf = targetAttr !== undefined && ["half", "half3", "quath"].includes(targetAttr.type_name);
    if (
      !closeWithScale(recomposition.toArray() as number[], input.targetLocalMatrix, targetHalf ? 3e-3 : 1e-6)
    ) {
      return fail("emitted writes disagree with the target transform; refusing to author");
    }
  }

  if (finalOrder !== input.order) {
    writes.push({ name: "xformOpOrder", type: "token_array", data: [...finalOrder] });
  }
  return { ok: true, writes };
}

function isMatrix4Data(data: unknown): data is number[] {
  return (
    Array.isArray(data) &&
    data.length === 16 &&
    data.every((v) => typeof v === "number" && Number.isFinite(v))
  );
}

// Animated-stage gizmo edit: one outer matrix4d at the front of xformOpOrder,
// normalized there when earlier writes displaced it or repeated it. Its value
// is M_new = target * rest^-1 so the paused frame lands on the drag target while
// the rest of the stack keeps animating relative to it.
export function composeOuterOffsetWrites(input: {
  order: string[];
  attrs: AttributeInfo[];
  currentLocalMatrix: number[];
  targetLocalMatrix: number[];
}): ComposeResult {
  const orderError = canComposeOrder(input.order, input.attrs);
  if (orderError !== null) return fail(orderError);
  for (const entry of input.order) {
    if (entry !== OUTER_GIZMO_OP && entry.replace(/^!(invert|inverted)!/, "") === OUTER_GIZMO_OP) {
      return fail("inverted outer gizmo op is not supported");
    }
  }
  if (!isMatrix4Data(input.currentLocalMatrix)) return fail("current transform is not a 4x4 matrix");
  if (!isMatrix4Data(input.targetLocalMatrix)) return fail("target transform is not a 4x4 matrix");

  const current = new THREE.Matrix4().fromArray(input.currentLocalMatrix);
  if (Math.abs(current.determinant()) < 1e-12) {
    return fail("transform stack is singular; cannot author a gizmo edit");
  }

  const restOrder = input.order.filter((entry) => entry !== OUTER_GIZMO_OP);
  const rest = new THREE.Matrix4();
  for (const entry of restOrder) {
    if (entry === RESET_TOKEN) continue;
    const built = opMatrix(entry, input.attrs);
    if ("error" in built) return fail(built.error);
    rest.multiply(built.matrix);
  }
  if (Math.abs(rest.determinant()) < 1e-12) {
    return fail("transform stack is singular; cannot author a gizmo edit");
  }
  const updated = new THREE.Matrix4().fromArray(input.targetLocalMatrix).multiply(rest.clone().invert());

  const insertAt = restOrder[0] === RESET_TOKEN ? 1 : 0;
  const newOrder = [...restOrder.slice(0, insertAt), OUTER_GIZMO_OP, ...restOrder.slice(insertAt)];
  const writes: OpWrite[] = [{ name: OUTER_GIZMO_OP, type: "matrix4d", data: updated.toArray() as number[] }];
  if (newOrder.length !== input.order.length || newOrder.some((v, i) => v !== input.order[i])) {
    writes.push({ name: "xformOpOrder", type: "token_array", data: newOrder });
  }
  return { ok: true, writes };
}
