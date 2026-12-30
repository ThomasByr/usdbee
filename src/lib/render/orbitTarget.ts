import * as THREE from "three";

export function isOrbitPress(
  button: number,
  mouseButtons: { LEFT: number; MIDDLE: number; RIGHT: number },
  mods: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean },
): boolean {
  const mapped =
    button === 0
      ? mouseButtons.LEFT
      : button === 1
        ? mouseButtons.MIDDLE
        : button === 2
          ? mouseButtons.RIGHT
          : -1;
  return mapped === THREE.MOUSE.ROTATE && !mods.ctrlKey && !mods.metaKey && !mods.shiftKey;
}

const scratchBox = new THREE.Box3();
const scratchUnion = new THREE.Box3();

export function computeOrbitPivotCenter(
  nodes: readonly THREE.Object3D[],
  out: THREE.Vector3,
): THREE.Vector3 | null {
  if (nodes.length === 0) return null;
  scratchUnion.makeEmpty();
  for (const node of nodes) {
    node.updateWorldMatrix(true, false);
    scratchBox.setFromObject(node, false);
    if (!scratchBox.isEmpty()) scratchUnion.union(scratchBox);
  }
  if (scratchUnion.isEmpty()) return null;
  return scratchUnion.getCenter(out);
}
