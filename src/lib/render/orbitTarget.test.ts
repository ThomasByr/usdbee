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

describe("focus look-at helpers", () => {
  it("computeLookAtQuaternion aims camera -Z forward directly at target", async () => {
    const mod = (await import("./orbitTarget.js")) as any;
    const pos = new THREE.Vector3(3, 4, 12);
    const target = new THREE.Vector3(-1, 2, 0);
    const up = new THREE.Vector3(0, 1, 0);
    const q = mod.computeLookAtQuaternion(pos, target, up);
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(q);
    const expected = target.clone().sub(pos).normalize();
    expect(forward.x).toBeCloseTo(expected.x, 8);
    expect(forward.y).toBeCloseTo(expected.y, 8);
    expect(forward.z).toBeCloseTo(expected.z, 8);
  });

  it("computeLookAtQuaternion handles target straight above position with finite unit quaternion", async () => {
    const mod = (await import("./orbitTarget.js")) as any;
    const pos = new THREE.Vector3(1, 2, 3);
    const target = new THREE.Vector3(1, 5, 3);
    const up = new THREE.Vector3(0, 1, 0);
    const q = mod.computeLookAtQuaternion(pos, target, up);
    expect(q).toBeTruthy();
    for (const c of [q.x, q.y, q.z, q.w]) expect(Number.isFinite(c)).toBe(true);
    expect(q.length()).toBeCloseTo(1, 6);
  });

  it("easeOutCubic maps endpoints, midpoint and clamps outside [0,1]", async () => {
    const mod = (await import("./orbitTarget.js")) as any;
    expect(mod.easeOutCubic(0)).toBeCloseTo(0, 10);
    expect(mod.easeOutCubic(1)).toBeCloseTo(1, 10);
    expect(mod.easeOutCubic(0.5)).toBeCloseTo(0.875, 10);
    expect(mod.easeOutCubic(-0.5)).toBeCloseTo(0, 10);
    expect(mod.easeOutCubic(1.5)).toBeCloseTo(1, 10);
  });

  it("slerping with eased progress produces strictly intermediate orientation at half time", async () => {
    const mod = (await import("./orbitTarget.js")) as any;
    const pos = new THREE.Vector3(0, 0, 0);
    const up = new THREE.Vector3(0, 1, 0);
    const startTarget = pos.clone().add(new THREE.Vector3(0, 0, -1));
    const target = pos.clone().add(new THREE.Vector3(5, 0, -5));
    const fromQ = mod.computeLookAtQuaternion(pos, startTarget, up);
    const toQ = mod.computeLookAtQuaternion(pos, target, up);
    const qHalf = new THREE.Quaternion().slerpQuaternions(fromQ, toQ, mod.easeOutCubic(0.5));
    const linearHalf = new THREE.Quaternion().slerpQuaternions(fromQ, toQ, 0.5);
    expect(qHalf.angleTo(fromQ)).toBeGreaterThan(linearHalf.angleTo(fromQ));
    expect(qHalf.angleTo(toQ)).toBeLessThan(linearHalf.angleTo(toQ));
  });
});

describe("isOrbitPivotAtGizmo and lock colors", () => {
  const fn = (p: THREE.Vector3, a: THREE.Vector3 | null, d: number) =>
    (orbitTargetNs as any).isOrbitPivotAtGizmo(p, a, d) as boolean;

  it("returns true for identical positions and tiny sub-tolerance jitter", () => {
    const p = new THREE.Vector3(1, 2, 3);
    const jitter = p.clone().add(new THREE.Vector3(5e-5, 0, 0));
    expect(fn(p, jitter, 0.34)).toBe(true);
    expect(fn(p, p.clone(), 0.34)).toBe(true);
  });

  it("returns false when pivot moves away by more than tolerance", () => {
    const p = new THREE.Vector3(1, 2, 3);
    const near = p.clone().add(new THREE.Vector3(1.5e-4, 0, 0));
    const far = p.clone().add(new THREE.Vector3(0.05, 0, 0));
    const diagonal = p.clone().add(new THREE.Vector3(-0.01, 0.02, 0));
    expect(fn(p, near, 0.34)).toBe(false);
    expect(fn(p, far, 0.34)).toBe(false);
    expect(fn(p, diagonal, 0.34)).toBe(false);
  });

  it("scales tolerance with camera distance and clamps floor and invalid distance", () => {
    const p = new THREE.Vector3(0, 0, 0);
    const at = (d: number) => p.clone().add(new THREE.Vector3(d, 0, 0));
    expect(fn(p, at(0.005), 100)).toBe(true);
    expect(fn(p, at(0.02), 100)).toBe(false);
    expect(fn(p, at(5e-5), 0)).toBe(true);
    expect(fn(p, at(2e-4), 0)).toBe(false);
    expect(fn(p, at(5e-5), NaN)).toBe(true);
    expect(fn(p, at(2e-4), NaN)).toBe(false);
    expect(fn(p, at(5e-5), -5)).toBe(true);
  });

  it("returns false for null gizmo anchor or non-finite coordinates", () => {
    const p = new THREE.Vector3(1, 2, 3);
    expect(fn(p, null, 0.34)).toBe(false);
    expect(fn(new THREE.Vector3(NaN, 2, 3), p, 0.34)).toBe(false);
    expect(fn(p, new THREE.Vector3(1, 2, Infinity), 0.34)).toBe(false);
    expect(fn(p, new THREE.Vector3(1, NaN, 3), 0.34)).toBe(false);
  });

  it("matches user scenarios: scroll/orbit keep lock, WASD, a/e turn and object move break it", () => {
    const anchor = new THREE.Vector3(0.2, 0, 0.1);
    const pivot = anchor.clone();
    expect(fn(pivot, anchor, 0.34)).toBe(true);
    expect(fn(pivot, anchor, 0.6)).toBe(true);
    pivot.add(new THREE.Vector3(0.05, 0.03, 0));
    expect(fn(pivot, anchor, 0.34)).toBe(false);
    pivot.copy(anchor);
    expect(fn(pivot, anchor, 0.34)).toBe(true);
    pivot.x += 0.04;
    expect(fn(pivot, anchor, 0.34)).toBe(false);
    pivot.copy(anchor);
    expect(fn(pivot, anchor, 0.34)).toBe(true);
    const movedAnchor = anchor.clone().add(new THREE.Vector3(0.08, 0, 0));
    expect(fn(pivot, movedAnchor, 0.34)).toBe(false);
    const camera = new THREE.Vector3(0, 0, 10);
    const orbitPivot = pivot.clone();
    const radiusBefore = camera.distanceTo(orbitPivot);
    const offset = camera.clone().sub(orbitPivot);
    offset.applyQuaternion(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.7));
    camera.copy(orbitPivot).add(offset);
    expect(camera.distanceTo(orbitPivot)).toBeCloseTo(radiusBefore, 6);
    expect(fn(pivot, anchor, camera.distanceTo(anchor))).toBe(true);
  });

  it("exports default orange and soft teal hex constants", () => {
    expect((orbitTargetNs as any).SELECTION_BOX_DEFAULT_HEX).toBe(0xffaa00);
    expect((orbitTargetNs as any).ORBIT_PIVOT_ON_GIZMO_HEX).toBe(0x2dd4bf);
  });
});

describe("stepOrbitPivotLock sticky lock", () => {
  const step = (l: boolean, a: boolean) => (orbitTargetNs as any).stepOrbitPivotLock(l, a) as boolean;

  it("stays false when unlocked even when pivot is at gizmo", () => {
    expect(step(false, true)).toBe(false);
    expect(step(false, false)).toBe(false);
  });

  it("is true only when locked and at gizmo", () => {
    expect(step(true, true)).toBe(true);
    expect(step(true, false)).toBe(false);
  });

  it("sequence orange on select then teal on focus then stays orange after WASD break", () => {
    let l = false;
    l = step(l, true);
    expect(l).toBe(false);
    l = true;
    l = step(l, true);
    expect(l).toBe(true);
    l = step(l, true);
    expect(l).toBe(true);
    l = step(l, true);
    expect(l).toBe(true);
    l = step(l, false);
    expect(l).toBe(false);
    l = step(l, true);
    expect(l).toBe(false);
  });
});
