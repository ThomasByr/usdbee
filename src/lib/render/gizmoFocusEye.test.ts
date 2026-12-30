import { describe, expect, it } from "vitest";
import * as THREE from "three";
import {
  FOCUS_EYE_FADE_MS,
  FOCUS_EYE_OFFSET_PX,
  FOCUS_EYE_TIMEOUT_MS,
  createFocusEyeActivity,
  gizmoEyeScreenPosition,
  isFocusEyeAwake,
  stepFocusEyeActivity,
} from "./gizmoFocusEye.js";

describe("focus eye visibility timing", () => {
  it("starts hidden when there was no recent hover or modifier", () => {
    const a = createFocusEyeActivity(1000);
    expect(isFocusEyeAwake(a, 1000)).toBe(false);
  });

  it("shows while hovering gizmo and stays visible for the full 2s timeout after hover ends", () => {
    const hovered = stepFocusEyeActivity(
      createFocusEyeActivity(1000),
      { hoveringGizmo: true, hoveringIcon: false, modifierHeld: false },
      1000,
    );
    expect(isFocusEyeAwake(hovered, 1000)).toBe(true);
    const left = stepFocusEyeActivity(
      hovered,
      { hoveringGizmo: false, hoveringIcon: false, modifierHeld: false },
      1010,
    );
    expect(left.lastActiveAt).toBe(1000);
    expect(isFocusEyeAwake(left, 2999)).toBe(true);
    expect(isFocusEyeAwake(left, 3000)).toBe(false);
  });

  it("resets the 2s timeout continuously while gizmo hover continues", () => {
    const a = stepFocusEyeActivity(
      createFocusEyeActivity(1000),
      { hoveringGizmo: true, hoveringIcon: false, modifierHeld: false },
      1000,
    );
    const b = stepFocusEyeActivity(
      a,
      { hoveringGizmo: true, hoveringIcon: false, modifierHeld: false },
      4500,
    );
    expect(b.lastActiveAt).toBe(4500);
    const left = stepFocusEyeActivity(
      b,
      { hoveringGizmo: false, hoveringIcon: false, modifierHeld: false },
      4600,
    );
    expect(left.lastActiveAt).toBe(4500);
    expect(isFocusEyeAwake(left, 6499)).toBe(true);
    expect(isFocusEyeAwake(left, 6500)).toBe(false);
  });

  it("stays visible while hovering the eye icon itself even without gizmo hover", () => {
    const a = stepFocusEyeActivity(
      createFocusEyeActivity(5000),
      { hoveringGizmo: false, hoveringIcon: true, modifierHeld: false },
      5000,
    );
    expect(isFocusEyeAwake(a, 5000)).toBe(true);
    const b = stepFocusEyeActivity(
      a,
      { hoveringGizmo: false, hoveringIcon: false, modifierHeld: false },
      5000,
    );
    expect(isFocusEyeAwake(b, 6999)).toBe(true);
    expect(isFocusEyeAwake(b, 7000)).toBe(false);
  });

  it("stays visible while Ctrl/Cmd modifier is held and starts 2s timeout on release", () => {
    const a = stepFocusEyeActivity(
      createFocusEyeActivity(10000),
      { hoveringGizmo: false, hoveringIcon: false, modifierHeld: true },
      10000,
    );
    expect(isFocusEyeAwake(a, 10000)).toBe(true);
    const b = stepFocusEyeActivity(
      a,
      { hoveringGizmo: false, hoveringIcon: false, modifierHeld: false },
      10000,
    );
    expect(isFocusEyeAwake(b, 11999)).toBe(true);
    expect(isFocusEyeAwake(b, 12000)).toBe(false);
  });

  it("does not expire while modifier is held even after long idle", () => {
    const a = stepFocusEyeActivity(
      createFocusEyeActivity(1000),
      { hoveringGizmo: false, hoveringIcon: false, modifierHeld: true },
      1000,
    );
    const b = stepFocusEyeActivity(
      a,
      { hoveringGizmo: false, hoveringIcon: false, modifierHeld: true },
      15000,
    );
    expect(b.lastActiveAt).toBe(15000);
    expect(isFocusEyeAwake(b, 15000)).toBe(true);
    expect(isFocusEyeAwake(b, 50000)).toBe(true);
  });

  it("combines hover and modifier with OR semantics via lastActiveAt", () => {
    const a = stepFocusEyeActivity(
      createFocusEyeActivity(1000),
      { hoveringGizmo: false, hoveringIcon: false, modifierHeld: true },
      1000,
    );
    const b = stepFocusEyeActivity(
      a,
      { hoveringGizmo: false, hoveringIcon: true, modifierHeld: false },
      2000,
    );
    expect(b.lastActiveAt).toBe(2000);
    const c = stepFocusEyeActivity(
      b,
      { hoveringGizmo: false, hoveringIcon: true, modifierHeld: false },
      5000,
    );
    expect(c.lastActiveAt).toBe(5000);
    const d = stepFocusEyeActivity(
      c,
      { hoveringGizmo: false, hoveringIcon: false, modifierHeld: false },
      5000,
    );
    expect(isFocusEyeAwake(d, 6999)).toBe(true);
    expect(isFocusEyeAwake(d, 7000)).toBe(false);
  });

  it("respects custom timeoutMs parameter", () => {
    const a = stepFocusEyeActivity(
      createFocusEyeActivity(1000),
      { hoveringGizmo: true, hoveringIcon: false, modifierHeld: false },
      1000,
    );
    const b = stepFocusEyeActivity(
      a,
      { hoveringGizmo: false, hoveringIcon: false, modifierHeld: false },
      1000,
    );
    expect(isFocusEyeAwake(b, 1499, 500)).toBe(true);
    expect(isFocusEyeAwake(b, 1500, 500)).toBe(false);
  });
});

describe("gizmoEyeScreenPosition", () => {
  function makeCam() {
    const cam = new THREE.PerspectiveCamera(60, 1000 / 800, 0.1, 100);
    cam.position.set(0, 0, 10);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld();
    return cam;
  }

  it("projects point at view center to screen center minus default offset", () => {
    const pos = gizmoEyeScreenPosition(new THREE.Vector3(0, 0, 0), makeCam(), 1000, 800);
    expect(pos.visible).toBe(true);
    expect(pos.x).toBeCloseTo(500, 5);
    expect(pos.y).toBeCloseTo(400 - 56, 5);
  });

  it("places icon offsetPx screen pixels above projected gizmo point and honors custom offsetPx", () => {
    const cam = makeCam();
    const def = gizmoEyeScreenPosition(new THREE.Vector3(2, 0, 0), cam, 1000, 800);
    expect(def.x).toBeGreaterThan(500);
    expect(def.y).toBeCloseTo(400 - FOCUS_EYE_OFFSET_PX, 4);
    const custom = gizmoEyeScreenPosition(new THREE.Vector3(2, 0, 0), cam, 1000, 800, 20);
    expect(custom.y).toBeCloseTo(380, 4);
  });

  it("returns visible false when gizmo is behind the camera", () => {
    const pos = gizmoEyeScreenPosition(new THREE.Vector3(0, 0, 20), makeCam(), 1000, 800);
    expect(pos.visible).toBe(false);
  });

  it("returns visible false when gizmo is closer to camera eye than near plane", () => {
    const pos = gizmoEyeScreenPosition(new THREE.Vector3(0, 0, 9.95), makeCam(), 1000, 800);
    expect(pos.visible).toBe(false);
  });

  it("returns finite off-center coordinates for off-axis points in front of camera", () => {
    const pos = gizmoEyeScreenPosition(new THREE.Vector3(3, 1.5, 0), makeCam(), 1000, 800);
    expect(Number.isFinite(pos.x)).toBe(true);
    expect(Number.isFinite(pos.y)).toBe(true);
    expect(pos.x).toBeGreaterThan(500);
    expect(pos.y).toBeLessThan(400 - 56);
    expect(pos.visible).toBe(true);
  });

  it("exports the user-chosen timing and offset constants", () => {
    expect(FOCUS_EYE_TIMEOUT_MS).toBe(2000);
    expect(FOCUS_EYE_FADE_MS).toBe(200);
    expect(FOCUS_EYE_OFFSET_PX).toBe(56);
  });
});
