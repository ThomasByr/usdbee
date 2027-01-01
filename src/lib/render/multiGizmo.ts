// Pure multi-selection gizmo math: target lookup, world-delta composition and
// all-or-nothing op planning. No runes or stores.
import * as THREE from "three";
import type { PrimAttributeWritesPayload, PrimDetails } from "../stage/types";
import {
  composeOpUpdate,
  defaultPreservingWrites,
  evaluateGizmoGate,
  readXformOpOrder,
  type GizmoMode,
} from "./xformOps.js";

export function meanWorldPositions(matrices: number[][]): [number, number, number] {
  if (matrices.length === 0) return [0, 0, 0];
  let x = 0;
  let y = 0;
  let z = 0;
  for (const m of matrices) {
    x += m[12] ?? 0;
    y += m[13] ?? 0;
    z += m[14] ?? 0;
  }
  return [x / matrices.length, y / matrices.length, z / matrices.length];
}

// Scratch reused across nodes: a supplied box list skips the subtree
// traversal, and an absent or empty box falls back to the node's world
// position.
const scratchBox = new THREE.Box3();
const scratchCenter = new THREE.Vector3();

export function meanBBoxCenters(
  nodes: readonly THREE.Object3D[],
  boxes?: readonly (THREE.Box3 | undefined)[],
): [number, number, number] | null {
  let x = 0;
  let y = 0;
  let z = 0;
  let count = 0;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    let box: THREE.Box3 | undefined;
    if (boxes) {
      box = boxes[i];
    } else {
      scratchBox.makeEmpty();
      box = scratchBox.setFromObject(node, false);
    }
    if (box && !box.isEmpty()) {
      box.getCenter(scratchCenter);
    } else {
      scratchCenter.setFromMatrixPosition(node.matrixWorld);
    }
    x += scratchCenter.x;
    y += scratchCenter.y;
    z += scratchCenter.z;
    count++;
  }
  return count === 0 ? null : [x / count, y / count, z / count];
}

export function computeCommonDelta(startAnchorWorld: number[], endAnchorWorld: number[]): number[] {
  const delta = new THREE.Matrix4().fromArray(endAnchorWorld);
  delta.multiply(new THREE.Matrix4().fromArray(startAnchorWorld).invert());
  return delta.toArray();
}

export function computeMultiTargetLocals(
  localMatrices: number[][],
  startSceneWorlds: number[][],
  endSceneWorlds: number[][],
): number[][] {
  return localMatrices.map((local, i) => {
    const matrix = new THREE.Matrix4().fromArray(local);
    matrix.multiply(new THREE.Matrix4().fromArray(startSceneWorlds[i]).invert());
    matrix.multiply(new THREE.Matrix4().fromArray(endSceneWorlds[i]));
    return matrix.toArray();
  });
}

export function collectMultiTargetNodes(
  paths: string[],
  loadedGroup: THREE.Object3D | null,
  primaryPath: string | null,
  primaryNode: THREE.Object3D | null,
): (THREE.Object3D | null)[] {
  return paths.map(
    (path) => loadedGroup?.getObjectByName(path) ?? (path === primaryPath ? primaryNode : null),
  );
}

export function planMultiGizmoWrites(
  items: { path: string; details: PrimDetails; targetLocalMatrix: number[] }[],
  mode: GizmoMode,
  opTime: number | null,
  defaultDetailsByPath?: Map<string, PrimDetails>,
): { ok: true; batch: PrimAttributeWritesPayload[] } | { ok: false; error: string } {
  const batch: PrimAttributeWritesPayload[] = [];
  for (const item of items) {
    if (!item.details.local_transform) {
      return { ok: false, error: `${item.path}: transform stack is not editable` };
    }
    const gate = evaluateGizmoGate(item.path, item.details);
    if (!gate.attachable) {
      return {
        ok: false,
        error: `${item.path}: ${gate.message ?? "transform stack is not editable"}`,
      };
    }
    const attrs = Array.isArray(item.details.attributes) ? item.details.attributes : [];
    const result = composeOpUpdate({
      mode,
      order: readXformOpOrder(attrs),
      attrs,
      localMatrix: item.details.local_transform,
      targetLocalMatrix: item.targetLocalMatrix,
    });
    if (!result.ok) return { ok: false, error: `${item.path}: ${result.error}` };
    let effectiveOps = result.writes;
    if (opTime !== null && defaultDetailsByPath !== undefined) {
      const def = defaultDetailsByPath.get(item.path);
      if (!def) {
        return { ok: false, error: `${item.path}: missing default details for keyframe authoring` };
      }
      effectiveOps = defaultPreservingWrites(result.writes, def, opTime);
    }
    const writes = effectiveOps.map((write) => ({
      name: write.name,
      value: { type: write.type, data: write.data },
      time: write.time !== undefined ? write.time : write.name === "xformOpOrder" ? null : opTime,
    }));
    batch.push({ path: item.path, writes, clear_names: [] });
  }
  return { ok: true, batch };
}
