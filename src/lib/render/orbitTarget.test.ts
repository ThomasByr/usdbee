import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { computeOrbitPivotCenter, isOrbitPress } from "./orbitTarget.js";

const mouseButtons = {
  LEFT: THREE.MOUSE.ROTATE,
  MIDDLE: THREE.MOUSE.DOLLY,
  RIGHT: THREE.MOUSE.PAN,
};

const noModifiers = { ctrlKey: false, metaKey: false, shiftKey: false };

describe("isOrbitPress", () => {
  it("matches only unmodified presses mapped to rotate", () => {
    expect(isOrbitPress(0, mouseButtons, noModifiers)).toBe(true);
    expect(isOrbitPress(0, mouseButtons, { ...noModifiers, ctrlKey: true })).toBe(false);
    expect(isOrbitPress(0, mouseButtons, { ...noModifiers, metaKey: true })).toBe(false);
    expect(isOrbitPress(0, mouseButtons, { ...noModifiers, shiftKey: true })).toBe(false);
    expect(isOrbitPress(0, { ...mouseButtons, LEFT: THREE.MOUSE.PAN }, noModifiers)).toBe(false);
    expect(
      isOrbitPress(
        1,
        { LEFT: THREE.MOUSE.PAN, MIDDLE: THREE.MOUSE.ROTATE, RIGHT: THREE.MOUSE.PAN },
        noModifiers,
      ),
    ).toBe(true);
    expect(isOrbitPress(2, { ...mouseButtons, RIGHT: THREE.MOUSE.ROTATE }, noModifiers)).toBe(true);
    expect(isOrbitPress(3, mouseButtons, noModifiers)).toBe(false);
  });
});

describe("computeOrbitPivotCenter", () => {
  it("returns the union bounding-box center without moving nodes", () => {
    const geometry = new THREE.BoxGeometry(2, 2, 2);
    const groupA = new THREE.Group();
    const meshA = new THREE.Mesh(geometry);
    groupA.add(meshA);
    const groupB = new THREE.Group();
    groupB.position.set(1, 0, 0);
    const meshB = new THREE.Mesh(geometry);
    meshB.position.set(3, 2, -2);
    groupB.add(meshB);

    const out = new THREE.Vector3(99, 99, 99);
    const result = computeOrbitPivotCenter([meshA, meshB], out);

    expect(result).toBe(out);
    expect(out.x).toBeCloseTo(2, 6);
    expect(out.y).toBeCloseTo(1, 6);
    expect(out.z).toBeCloseTo(-1, 6);
    expect(meshA.position.toArray()).toEqual([0, 0, 0]);
    expect(meshB.position.toArray()).toEqual([3, 2, -2]);
  });

  it("returns null when there are no nodes", () => {
    expect(computeOrbitPivotCenter([], new THREE.Vector3())).toBeNull();
  });
});
