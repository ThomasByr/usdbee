import * as THREE from "three";

export const FOCUS_EYE_TIMEOUT_MS = 2000;
export const FOCUS_EYE_FADE_MS = 200;
export const FOCUS_EYE_OFFSET_PX = 56;

export interface FocusEyeActivity {
  hoveringGizmo: boolean;
  hoveringIcon: boolean;
  modifierHeld: boolean;
  lastActiveAt: number;
}

export function createFocusEyeActivity(nowMs = 0): FocusEyeActivity {
  return {
    hoveringGizmo: false,
    hoveringIcon: false,
    modifierHeld: false,
    lastActiveAt: nowMs - FOCUS_EYE_TIMEOUT_MS - 1,
  };
}

export function stepFocusEyeActivity(
  prev: FocusEyeActivity,
  inputs: { hoveringGizmo: boolean; hoveringIcon: boolean; modifierHeld: boolean },
  nowMs: number,
): FocusEyeActivity {
  const active = inputs.hoveringGizmo || inputs.hoveringIcon || inputs.modifierHeld;
  return { ...inputs, lastActiveAt: active ? nowMs : prev.lastActiveAt };
}

export function isFocusEyeAwake(
  activity: FocusEyeActivity,
  nowMs: number,
  timeoutMs = FOCUS_EYE_TIMEOUT_MS,
): boolean {
  return (
    activity.hoveringGizmo ||
    activity.hoveringIcon ||
    activity.modifierHeld ||
    nowMs - activity.lastActiveAt < timeoutMs
  );
}

export function gizmoEyeScreenPosition(
  worldCenter: THREE.Vector3,
  camera: THREE.Camera,
  width: number,
  height: number,
  offsetPx = FOCUS_EYE_OFFSET_PX,
): { x: number; y: number; visible: boolean } {
  camera.updateMatrixWorld();
  const view = worldCenter.clone().applyMatrix4(camera.matrixWorldInverse);
  const near = (camera as THREE.PerspectiveCamera).near ?? 0.1;
  const inFront = view.z < -Math.max(0.1, near);
  const ndc = worldCenter.clone().project(camera);
  const x = (ndc.x * 0.5 + 0.5) * width;
  const y = (0.5 - ndc.y * 0.5) * height - offsetPx;
  const visible = inFront && Number.isFinite(x) && Number.isFinite(y) && ndc.z >= -1 && ndc.z <= 1;
  return { x, y, visible };
}
