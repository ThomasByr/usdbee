import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { computeOrbitPivotCenter, isOrbitPress } from "./orbitTarget.js";
import * as orbitTargetNs from "./orbitTarget.js";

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

type RigidOrbitFn = (
  pivot: THREE.Vector3,
  position: THREE.Vector3,
  quaternion: THREE.Quaternion,
  dxPixels: number,
  dyPixels: number,
  viewportHeight: number,
  invertX: boolean,
  invertY: boolean,
) => void;

type YawInPlaceFn = (
  position: THREE.Vector3,
  quaternion: THREE.Quaternion,
  pivot: THREE.Vector3,
  angleRad: number,
  up: THREE.Vector3,
) => void;

const orbitTarget = orbitTargetNs as unknown as {
  applyRigidOrbitAroundPivot: RigidOrbitFn;
  applyYawAtCameraInPlace: YawInPlaceFn;
};

describe("applyRigidOrbitAroundPivot", () => {
  it("preserves radius and keeps view aligned when initially facing pivot", () => {
    const pivot = new THREE.Vector3(3, -2, 1);
    const position = new THREE.Vector3(3, -2, 11);
    const m = new THREE.Matrix4().lookAt(position, pivot, new THREE.Vector3(0, 1, 0));
    const quaternion = new THREE.Quaternion().setFromRotationMatrix(m);

    orbitTarget.applyRigidOrbitAroundPivot(pivot, position, quaternion, 50, 30, 800, false, false);

    expect(position.distanceTo(pivot)).toBeCloseTo(10, 10);
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(quaternion);
    const toPivot = pivot.clone().sub(position).normalize();
    expect(forward.dot(toPivot)).toBeCloseTo(1, 8);
  });

  it("rotates around pivot at fixed radius without turning camera toward it when initially off-axis", () => {
    const pivot = new THREE.Vector3(3, -2, 1);
    const position = new THREE.Vector3(3, -2, 11);
    const m = new THREE.Matrix4().lookAt(position, pivot, new THREE.Vector3(0, 1, 0));
    const quaternion = new THREE.Quaternion().setFromRotationMatrix(m);
    quaternion.premultiply(
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), THREE.MathUtils.degToRad(35)),
    );
    const angleBetween = (q: THREE.Quaternion, pos: THREE.Vector3, piv: THREE.Vector3) =>
      new THREE.Vector3(0, 0, -1).applyQuaternion(q).angleTo(piv.clone().sub(pos).normalize());
    const angle0 = angleBetween(quaternion, position, pivot);
    const oldPos = position.clone();

    orbitTarget.applyRigidOrbitAroundPivot(pivot, position, quaternion, 60, -40, 800, false, false);

    expect(position.distanceTo(pivot)).toBeCloseTo(10, 8);
    expect(angleBetween(quaternion, position, pivot)).toBeCloseTo(angle0, 6);
    expect(position.distanceTo(oldPos)).toBeGreaterThan(0.5);
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(quaternion);
    const toPivotAfter = pivot.clone().sub(position).normalize();
    expect(forward.dot(toPivotAfter)).toBeLessThan(0.999);
  });

  it("matches non-inverted orbit signs and invert flags", () => {
    const orbitFrom = (dx: number, dy: number, invertX = false, invertY = false) => {
      const pivot = new THREE.Vector3(0, 0, 0);
      const position = new THREE.Vector3(0, 0, 10);
      const quaternion = new THREE.Quaternion();
      orbitTarget.applyRigidOrbitAroundPivot(pivot, position, quaternion, dx, dy, 800, invertX, invertY);
      return position;
    };

    expect(orbitFrom(100, 0).x).toBeLessThan(0);
    expect(orbitFrom(100, 0, true).x).toBeGreaterThan(0);
    expect(orbitFrom(0, 100).y).toBeGreaterThan(0);
    expect(orbitFrom(0, 100, false, true).y).toBeLessThan(0);
  });

  it("leaves vectors and quaternion untouched when delta is zero", () => {
    const pivot = new THREE.Vector3(1, 2, 3);
    const position = new THREE.Vector3(4, 5, 6);
    const quaternion = new THREE.Quaternion(0.1, 0.2, 0.3, 0.4);

    orbitTarget.applyRigidOrbitAroundPivot(pivot, position, quaternion, 0, 0, 800, false, false);

    expect(position.toArray()).toEqual([4, 5, 6]);
    expect(quaternion.toArray()).toEqual([0.1, 0.2, 0.3, 0.4]);
    expect(pivot.toArray()).toEqual([1, 2, 3]);
  });

  it("clamps polar angle near a pole without NaN", () => {
    for (const dy of [-5000, 5000, -400, 400]) {
      const pivot = new THREE.Vector3(0, 0, 0);
      const position = new THREE.Vector3(0, 9.999, 0.1);
      const quaternion = new THREE.Quaternion();
      const radius = position.distanceTo(pivot);

      orbitTarget.applyRigidOrbitAroundPivot(pivot, position, quaternion, 0, dy, 800, false, false);

      expect(position.toArray().every(Number.isFinite)).toBe(true);
      expect(quaternion.toArray().every(Number.isFinite)).toBe(true);
      expect(position.distanceTo(pivot)).toBeCloseTo(radius, 6);
      expect(quaternion.length()).toBeCloseTo(1, 9);
    }
  });
});

describe("applyYawAtCameraInPlace", () => {
  it("turns view in place at fixed radius and moves center along view", () => {
    const position = new THREE.Vector3(0, 0, 10);
    const quaternion = new THREE.Quaternion();
    const pivot = new THREE.Vector3(0, 0, 0);

    orbitTarget.applyYawAtCameraInPlace(position, quaternion, pivot, 0.3, new THREE.Vector3(0, 1, 0));

    expect(position.toArray()).toEqual([0, 0, 10]);
    expect(position.distanceTo(pivot)).toBeCloseTo(10, 8);
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(quaternion);
    expect(forward.x).toBeLessThan(0);
    expect(pivot.x).toBeCloseTo(forward.x * 10, 8);
    const toPivot = pivot.clone().sub(position).normalize();
    expect(forward.dot(toPivot)).toBeCloseTo(1, 8);
    expect(pivot.x).toBeLessThan(0);
  });

  it("is a no-op when the angle is zero", () => {
    const position = new THREE.Vector3(1, 2, 3);
    const quaternion = new THREE.Quaternion(0.1, 0.2, 0.3, 0.4);
    const pivot = new THREE.Vector3(4, 5, 6);

    orbitTarget.applyYawAtCameraInPlace(position, quaternion, pivot, 0, new THREE.Vector3(0, 1, 0));

    expect(position.toArray()).toEqual([1, 2, 3]);
    expect(quaternion.toArray()).toEqual([0.1, 0.2, 0.3, 0.4]);
    expect(pivot.toArray()).toEqual([4, 5, 6]);
  });
});
