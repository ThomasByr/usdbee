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

const MIN_ORBIT_POLAR = 0.01;
const MAX_ORBIT_POLAR = Math.PI - 0.01;
const MIN_ORBIT_RADIUS = 1e-6;
const ORBIT_WORLD_UP = new THREE.Vector3(0, 1, 0);

const orbitYawScratch = new THREE.Quaternion();
const orbitCandidateQuatScratch = new THREE.Quaternion();
const orbitPitchScratch = new THREE.Quaternion();
const orbitTotalScratch = new THREE.Quaternion();
const orbitRightScratch = new THREE.Vector3();
const orbitOffsetScratch = new THREE.Vector3();
const orbitUpScratch = new THREE.Vector3();

export function applyRigidOrbitAroundPivot(
  pivot: THREE.Vector3,
  position: THREE.Vector3,
  quaternion: THREE.Quaternion,
  dxPixels: number,
  dyPixels: number,
  viewportHeight: number,
  invertX: boolean,
  invertY: boolean,
): void {
  if (dxPixels === 0 && dyPixels === 0) return;

  const anglePerPixel = (2 * Math.PI) / Math.max(1, viewportHeight);
  const yawAngle = -dxPixels * anglePerPixel * (invertX ? -1 : 1);
  const qYaw = orbitYawScratch.setFromAxisAngle(ORBIT_WORLD_UP, yawAngle);

  const candidateQuat = orbitCandidateQuatScratch.copy(quaternion).premultiply(qYaw);
  const rightAfterYaw = orbitRightScratch.set(1, 0, 0).applyQuaternion(candidateQuat).normalize();
  const pitchAngle = -dyPixels * anglePerPixel * (invertY ? -1 : 1);
  const qPitch = orbitPitchScratch.setFromAxisAngle(rightAfterYaw, pitchAngle);
  const qTotal = orbitTotalScratch.copy(qYaw).premultiply(qPitch);

  const offsetAfter = orbitOffsetScratch.copy(position).sub(pivot).applyQuaternion(qTotal);
  const radius = offsetAfter.length();
  if (radius < MIN_ORBIT_RADIUS) return;
  const phi = Math.acos(Math.max(-1, Math.min(1, offsetAfter.y / radius)));
  const qFinal = phi >= MIN_ORBIT_POLAR && phi <= MAX_ORBIT_POLAR ? qTotal : qYaw;

  position.sub(pivot).applyQuaternion(qFinal).add(pivot);
  quaternion.premultiply(qFinal).normalize();
}

export function applyYawAtCameraInPlace(
  position: THREE.Vector3,
  quaternion: THREE.Quaternion,
  pivot: THREE.Vector3,
  angleRad: number,
  up: THREE.Vector3,
): void {
  if (angleRad === 0) return;

  const axis = orbitUpScratch.copy(up).normalize();
  const q = orbitYawScratch.setFromAxisAngle(axis, angleRad);
  pivot.sub(position).applyQuaternion(q).add(position);
  quaternion.premultiply(q).normalize();
}

export function easeOutCubic(t: number): number {
  const u = Math.min(1, Math.max(0, t));
  return 1 - Math.pow(1 - u, 3);
}

export function computeLookAtQuaternion(
  position: THREE.Vector3,
  target: THREE.Vector3,
  up: THREE.Vector3,
): THREE.Quaternion {
  const m = new THREE.Matrix4().lookAt(position, target, up);
  return new THREE.Quaternion().setFromRotationMatrix(m);
}
