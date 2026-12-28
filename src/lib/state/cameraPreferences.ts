import { requestShadowUpdate } from "#lib/three/shadowMapUpdate.js";

export const DEFAULT_FOV = 75;
export const CAMERA_FOV_KEY = "cameraFov";
export const CAMERA_DAMPING_KEY = "cameraDamping";

export interface CameraFovTarget {
  fov: number;
  camera: { fov: number; updateProjectionMatrix(): void } | null | undefined;
}

export interface CameraDampingTarget {
  enableDamping: boolean;
  controls: { enableDamping: boolean } | null | undefined;
}

export function applyFov(viewer: CameraFovTarget, fov: number): void {
  viewer.fov = fov;
  if (viewer.camera) {
    viewer.camera.fov = fov;
    viewer.camera.updateProjectionMatrix();
    requestShadowUpdate();
  }
}

export function saveFov(viewer: { fov: number }): void {
  localStorage.setItem(CAMERA_FOV_KEY, viewer.fov.toString());
}

export function resetFov(viewer: CameraFovTarget): void {
  applyFov(viewer, DEFAULT_FOV);
  saveFov(viewer);
}

export function setDamping(viewer: CameraDampingTarget, enabled: boolean): void {
  viewer.enableDamping = enabled;
  if (viewer.controls) viewer.controls.enableDamping = enabled;
  localStorage.setItem(CAMERA_DAMPING_KEY, enabled.toString());
}

export function toggleDamping(viewer: CameraDampingTarget): void {
  setDamping(viewer, !viewer.enableDamping);
}

export function syncVariantModalOpen(hasInventory: boolean, disabled: boolean, open: boolean): boolean {
  return disabled || !hasInventory ? false : open;
}

export function toggleVariantModalOpen(open: boolean): boolean {
  return !open;
}
