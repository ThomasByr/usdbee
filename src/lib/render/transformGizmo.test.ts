// Anchored gizmo math (bbox-center anchor): the proxy carries the knob at
// the selection's box center while the commit still authors the prim's
// true world matrix. The correction is pure and pinned here.

import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { gizmoAnchorCenter } from "./gizmoCommit.svelte";
import { gizmoCorrection, previewLocalMatrix, TransformGizmo } from "./transformGizmo";

const IDENTITY = new THREE.Matrix4();

function translation(x: number, y: number, z: number): THREE.Matrix4 {
  return new THREE.Matrix4().makeTranslation(x, y, z);
}

function rotZ(deg: number): THREE.Matrix4 {
  return new THREE.Matrix4().makeRotationZ((deg * Math.PI) / 180);
}

function close(actual: THREE.Matrix4, expected: THREE.Matrix4, digits = 6) {
  const a = actual.toArray();
  const e = expected.toArray();
  for (let i = 0; i < 16; i++) expect(a[i]).toBeCloseTo(e[i], digits);
}

describe("gizmoCorrection", () => {
  it("is the identity when the proxy pose is the world matrix", () => {
    const world = translation(10, -4, 3);
    close(gizmoCorrection(world, world), IDENTITY);
  });

  it("maps the proxy pose back to the prim's origin", () => {
    const world = translation(10, 0, 0);
    const proxy = translation(30, 5, 0);
    const correction = gizmoCorrection(proxy, world);
    close(proxy.clone().multiply(correction), world);
  });

  it("commits a translate drag as the dragged delta", () => {
    const world = translation(10, 0, 0);
    const proxy = translation(30, 5, 0);
    const correction = gizmoCorrection(proxy, world);
    // TransformControls translates the proxy in world space.
    const endProxy = translation(2, 0, 0).multiply(proxy);
    close(endProxy.clone().multiply(correction), translation(12, 0, 0));
  });

  it("commits a rotate drag about the visible center, not the prim origin", () => {
    const world = translation(10, 0, 0);
    const center = new THREE.Vector3(30, 5, 0);
    const proxy = translation(center.x, center.y, center.z);
    const correction = gizmoCorrection(proxy, world);
    // A 90 degree Z spin about the proxy's own origin.
    const endProxy = proxy.clone().multiply(rotZ(90));
    const expected = translation(center.x, center.y, center.z)
      .multiply(rotZ(90))
      .multiply(translation(-center.x, -center.y, -center.z))
      .multiply(world);
    close(endProxy.clone().multiply(correction), expected);
    // The prim origin orbits the center: (10,0,0) -> (30,5,0) + rotZ90*([-20,-5,0]).
    const origin = new THREE.Vector3(0, 0, 0).applyMatrix4(expected);
    expect(origin.x).toBeCloseTo(35, 6);
    expect(origin.y).toBeCloseTo(-15, 6);
  });
});

describe("previewLocalMatrix", () => {
  it("is the world pose when the parent is the identity", () => {
    const endWorld = translation(3, -2, 7).multiply(rotZ(30));
    close(previewLocalMatrix(IDENTITY, endWorld), endWorld);
  });

  it("strips the parent transform from the world pose", () => {
    const endWorld = translation(10, 0, 0);
    close(previewLocalMatrix(translation(5, 0, 0), endWorld), translation(5, 0, 0));
    // A rotated parent: the preview must undo the full parent pose, not
    // just its translation.
    const parent = translation(5, 0, 0).multiply(rotZ(45));
    close(previewLocalMatrix(parent, endWorld), parent.clone().invert().multiply(endWorld));
  });
});

// The controls only need the event-listener surface; the per-frame pose sync
// reuses the same attach path, so only the proxy pose and the attach latch
// are observed here.
function makeGizmo(): TransformGizmo {
  const domElement = {
    addEventListener: () => {},
    removeEventListener: () => {},
    style: {},
  } as unknown as HTMLElement;
  return new TransformGizmo(new THREE.PerspectiveCamera(), domElement, new THREE.Scene(), { enabled: true });
}

describe("TransformGizmo drag preview", () => {
  it("fires onPreview with the prim's end world pose", () => {
    const gizmo = makeGizmo();
    const world = translation(10, 0, 0);
    gizmo.attach(world, new THREE.Vector3(30, 5, 0));
    const proxy = gizmo.controls.object!;
    // The correction attach latched, recomputed from the pinned math.
    const correction = gizmoCorrection(proxy.matrix, world);
    const onPreview = vi.fn();
    gizmo.onPreview = onPreview;

    // Assigning the property stands in for TransformControls' own pointer
    // handlers: a dispatched dragging-changed event does not set it.
    (gizmo.controls as any).dragging = true;
    // TransformControls translates the proxy in world space.
    proxy.position.set(32, 5, 0);
    proxy.updateMatrix();
    gizmo.controls.dispatchEvent({ type: "objectChange" });

    expect(onPreview).toHaveBeenCalledTimes(1);
    close(onPreview.mock.calls[0][0], proxy.matrixWorld.clone().multiply(correction));
    // T(32,5,0) * inv(T(30,5,0)) * T(10,0,0) = T(12,0,0).
    close(onPreview.mock.calls[0][0], translation(12, 0, 0));
  });

  it("stays silent outside a drag", () => {
    const gizmo = makeGizmo();
    gizmo.attach(translation(10, 0, 0), new THREE.Vector3(30, 5, 0));
    const onPreview = vi.fn();
    gizmo.onPreview = onPreview;

    (gizmo.controls as any).dragging = false;
    gizmo.controls.object!.position.set(32, 5, 0);
    gizmo.controls.object!.updateMatrix();
    gizmo.controls.dispatchEvent({ type: "objectChange" });

    expect(onPreview).not.toHaveBeenCalled();
  });
});

describe("gizmoAnchorCenter", () => {
  it("returns null without a selection", () => {
    expect(gizmoAnchorCenter({ selectedNode: null })).toBeNull();
  });

  it("returns null for a node with no geometry", () => {
    expect(gizmoAnchorCenter({ selectedNode: new THREE.Group() })).toBeNull();
  });

  it("returns the box center of the selected node", () => {
    // Geometry far from the group origin, like an asset authored off-origin.
    const group = new THREE.Group();
    group.position.set(5, 0, 0);
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 4, 6));
    mesh.position.set(100, 10, 0);
    group.add(mesh);
    mesh.updateMatrixWorld();
    const center = gizmoAnchorCenter({ selectedNode: group });
    expect(center).not.toBeNull();
    expect(center!.x).toBeCloseTo(105, 6);
    expect(center!.y).toBeCloseTo(10, 6);
    expect(center!.z).toBeCloseTo(0, 6);
  });
});

import { afterEach } from "vitest";

describe("snap translate and scale relative to drag start", () => {
  const W = 1200;
  const H = 800;
  const DEG = Math.PI / 180;
  const created: TransformGizmo[] = [];

  const domElement = {
    style: {},
    clientWidth: W,
    clientHeight: H,
    ownerDocument: { addEventListener: () => {}, removeEventListener: () => {} },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: W, height: H }),
    addEventListener: () => {},
    removeEventListener: () => {},
    setPointerCapture: () => {},
    releasePointerCapture: () => {},
  } as unknown as HTMLElement;

  interface Env {
    scene: THREE.Scene;
    camera: THREE.OrthographicCamera;
    gizmo: TransformGizmo;
    proxy: THREE.Object3D;
  }

  afterEach(() => {
    for (const gizmo of created.splice(0)) gizmo.dispose();
  });

  function makeEnv(view = new THREE.Vector3(4, 5, 7)): Env {
    const scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(-6, 6, 4, -4, 0.1, 100);
    camera.position.copy(view);
    camera.lookAt(0, 0, 0);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);
    const gizmo = new TransformGizmo(camera, domElement, scene, { enabled: true });
    created.push(gizmo);
    return { scene, camera, gizmo, proxy: gizmo.controls.object! };
  }

  function projectPx(camera: THREE.Camera, world: THREE.Vector3): { px: number; py: number } {
    const v = world.clone().project(camera);
    return { px: ((v.x + 1) / 2) * W, py: ((1 - v.y) / 2) * H };
  }

  function pointerFromPx(px: number, py: number, button: number): PointerEvent {
    return { x: (px / W) * 2 - 1, y: -(py / H) * 2 + 1, button } as unknown as PointerEvent;
  }

  function screenDir(camera: THREE.Camera, origin: THREE.Vector3, worldDir: THREE.Vector3) {
    const p0 = projectPx(camera, origin);
    const p1 = projectPx(camera, origin.clone().add(worldDir.clone().normalize().multiplyScalar(0.1)));
    const dx = p1.px - p0.px;
    const dy = p1.py - p0.py;
    const len = Math.hypot(dx, dy);
    return len < 1e-9 ? { dx: 0, dy: 0 } : { dx: dx / len, dy: dy / len };
  }

  function pxAlongScreen(
    camera: THREE.Camera,
    startPos: THREE.Vector3,
    endPos: THREE.Vector3,
    worldDir: THREE.Vector3,
  ): number {
    const s = screenDir(camera, startPos, worldDir);
    const pA = projectPx(camera, startPos);
    const pB = projectPx(camera, endPos);
    return (pB.px - pA.px) * s.dx + (pB.py - pA.py) * s.dy;
  }

  function axisDirFor(axis: string, quaternion: THREE.Quaternion, local: boolean): THREE.Vector3 {
    const a = new THREE.Vector3();
    if (axis.includes("X")) a.x = 1;
    if (axis.includes("Y")) a.y = 1;
    if (axis.includes("Z")) a.z = 1;
    if (a.lengthSq() === 0) a.set(1, 0, 0);
    if (local) a.applyQuaternion(quaternion);
    return a.normalize();
  }

  function frame(env: Env): void {
    env.proxy.updateMatrix();
    env.scene.updateMatrixWorld(true);
    (env.gizmo.controls.getHelper() as THREE.Object3D).updateMatrixWorld(true);
  }

  type GizmoAxis = NonNullable<TransformGizmo["controls"]["axis"]>;

  function begin(env: Env, px: number, py: number, axis: GizmoAxis): void {
    env.gizmo.controls.axis = axis;
    frame(env);
    env.gizmo.controls.pointerDown(pointerFromPx(px, py, 0));
    expect(env.gizmo.controls.dragging).toBe(true);
    expect(env.gizmo.controls.axis).toBe(axis);
  }

  function move(env: Env, px: number, py: number): void {
    frame(env);
    env.gizmo.controls.pointerMove(pointerFromPx(px, py, -1));
  }

  function end(env: Env, px: number, py: number): void {
    env.gizmo.controls.pointerUp(pointerFromPx(px, py, 0));
  }

  function expectPos(v: THREE.Vector3, x: number, y: number, z: number): void {
    expect(v.x).toBeCloseTo(x, 4);
    expect(v.y).toBeCloseTo(y, 4);
    expect(v.z).toBeCloseTo(z, 4);
  }

  function expectScale(s: THREE.Vector3, x: number, y: number, z: number): void {
    expect(s.x).toBeCloseTo(x, 4);
    expect(s.y).toBeCloseTo(y, 4);
    expect(s.z).toBeCloseTo(z, 4);
  }

  interface TranslateOpts {
    axis: GizmoAxis;
    space: "world" | "local";
    position: [number, number, number];
    quaternion?: THREE.Quaternion;
    deltasPx: number[];
    view?: THREE.Vector3;
    snapPx?: number;
    frustumScale?: number;
  }

  function driveTranslate(opts: TranslateOpts) {
    const env = makeEnv(opts.view);
    if (opts.frustumScale !== undefined) {
      const cam = env.camera;
      cam.left *= opts.frustumScale;
      cam.right *= opts.frustumScale;
      cam.top *= opts.frustumScale;
      cam.bottom *= opts.frustumScale;
      cam.updateProjectionMatrix();
      cam.updateMatrixWorld(true);
    }
    env.gizmo.applySettings({
      space: opts.space,
      translationSnap: opts.snapPx ?? 10,
      rotationSnap: 10 * DEG,
      scaleSnap: 0.1,
    });
    const quaternion = opts.quaternion ?? new THREE.Quaternion();
    const pos = new THREE.Vector3(opts.position[0], opts.position[1], opts.position[2]);
    env.gizmo.attach(new THREE.Matrix4().compose(pos, quaternion, new THREE.Vector3(1, 1, 1)), null);
    env.gizmo.controls.mode = "translate";
    env.gizmo.controls.space = opts.space;
    const origin = env.proxy.position.clone();
    const local = opts.space === "local" && opts.axis !== "XYZ";
    const dirWorld = axisDirFor(opts.axis, env.proxy.quaternion, local);
    const sd = screenDir(env.camera, origin, dirWorld);
    const p0 = projectPx(env.camera, origin);
    begin(env, p0.px, p0.py, opts.axis);
    const rows = opts.deltasPx.map((d) => {
      move(env, p0.px + sd.dx * d, p0.py + sd.dy * d);
      return { pos: env.proxy.position.clone() };
    });
    const last = opts.deltasPx[opts.deltasPx.length - 1];
    end(env, p0.px + sd.dx * last, p0.py + sd.dy * last);
    return { env, rows };
  }

  interface ScaleOpts {
    axis: GizmoAxis;
    scale: [number, number, number];
    quaternion?: THREE.Quaternion;
    position?: [number, number, number];
    deltasPx: number[];
    view?: THREE.Vector3;
    scaleStep?: number;
  }

  function driveScale(opts: ScaleOpts) {
    const env = makeEnv(opts.view);
    env.gizmo.applySettings({
      space: "world",
      translationSnap: 10,
      rotationSnap: 10 * DEG,
      scaleSnap: opts.scaleStep ?? 0.1,
    });
    const quaternion = opts.quaternion ?? new THREE.Quaternion();
    const position = opts.position ?? [0.137, 0.249, 0.017];
    const pos = new THREE.Vector3(position[0], position[1], position[2]);
    const scale = new THREE.Vector3(opts.scale[0], opts.scale[1], opts.scale[2]);
    env.gizmo.attach(new THREE.Matrix4().compose(pos, quaternion, scale), null);
    env.gizmo.controls.mode = "scale";
    env.gizmo.controls.space = "world";
    const origin = env.proxy.position.clone();
    const dirWorld = axisDirFor(opts.axis, env.proxy.quaternion, true);
    const grab = origin.clone().add(dirWorld.clone().multiplyScalar(0.5));
    const p0 = projectPx(env.camera, grab);
    const sd = screenDir(env.camera, grab, dirWorld);
    begin(env, p0.px, p0.py, opts.axis);
    const rows = opts.deltasPx.map((d) => {
      move(env, p0.px + sd.dx * d, p0.py + sd.dy * d);
      return { scale: env.proxy.scale.clone() };
    });
    const last = opts.deltasPx[opts.deltasPx.length - 1];
    end(env, p0.px + sd.dx * last, p0.py + sd.dy * last);
    return { env, rows };
  }

  it("applySettings disables native translate/scale snap and keeps rotation snap and space", () => {
    const env = makeEnv();
    env.gizmo.applySettings({
      space: "local",
      translationSnap: 1,
      rotationSnap: (15 * Math.PI) / 180,
      scaleSnap: 0.1,
    });
    expect(env.gizmo.controls.translationSnap).toBe(0);
    expect(env.gizmo.controls.scaleSnap).toBe(0);
    expect(env.gizmo.controls.rotationSnap).toBeCloseTo(Math.PI / 12, 6);
    expect(env.gizmo.controls.space).toBe("local");
  });

  it("screen-space translate world X moves on a ~10px cursor step from fractional start without teleporting", () => {
    const start = new THREE.Vector3(0.137, 0.249, 0.017);
    const deltasPx = [2, 4, 8, 12, 24];
    const { env, rows } = driveTranslate({
      axis: "X",
      space: "world",
      position: [start.x, start.y, start.z],
      deltasPx,
    });
    const along = rows.map((row) => pxAlongScreen(env.camera, start, row.pos, new THREE.Vector3(1, 0, 0)));
    for (let i = 0; i < deltasPx.length; i++) {
      expect(along[i]).toBeCloseTo(Math.round(deltasPx[i] / 10) * 10, 3);
    }
    const nonzeroDistinct = new Set(along.filter((v) => Math.abs(v) > 1).map((v) => Math.round(v)));
    expect(nonzeroDistinct.size).toBeGreaterThanOrEqual(2);
    for (const row of rows) {
      expect(row.pos.y).toBeCloseTo(start.y, 4);
      expect(row.pos.z).toBeCloseTo(start.z, 4);
    }

    const envA = makeEnv();
    envA.gizmo.applySettings({ space: "world", translationSnap: 10, rotationSnap: 10 * DEG, scaleSnap: 0.1 });
    const world = new THREE.Matrix4().compose(
      new THREE.Vector3(0.137, 0.249, 0.017),
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 90 * DEG),
      new THREE.Vector3(1, 1, 1),
    );
    envA.gizmo.attach(world, new THREE.Vector3(0.5, 0.6, 0.7));
    envA.gizmo.controls.mode = "translate";
    envA.gizmo.controls.space = "world";
    const origin = envA.proxy.position.clone();
    const sd = screenDir(envA.camera, origin, new THREE.Vector3(1, 0, 0));
    const p0 = projectPx(envA.camera, origin);
    const onPreview = vi.fn();
    const onCommit = vi.fn();
    envA.gizmo.onPreview = onPreview;
    envA.gizmo.onCommit = onCommit;
    begin(envA, p0.px, p0.py, "X");
    move(envA, p0.px + sd.dx * 57, p0.py + sd.dy * 57);
    expect(onPreview.mock.calls.length).toBeGreaterThan(0);
    const preview = onPreview.mock.calls[onPreview.mock.calls.length - 1][0] as THREE.Matrix4;
    end(envA, p0.px + sd.dx * 57, p0.py + sd.dy * 57);
    expect(onCommit).toHaveBeenCalledTimes(1);
    const commit = onCommit.mock.calls[0][0] as { startWorld: THREE.Matrix4; endWorld: THREE.Matrix4 };
    close(preview, commit.endWorld, 5);
    expectPos(new THREE.Vector3().setFromMatrixPosition(commit.startWorld), 0.137, 0.249, 0.017);
  });

  it("screen-space translate steps are invariant to camera zoom", () => {
    const start = new THREE.Vector3(0.137, 0.249, 0.017);
    const deltasPx = [8, 16, 26];
    const expected = deltasPx.map((d) => Math.round(d / 10) * 10);
    for (const frustumScale of [1, 0.1]) {
      const { env, rows } = driveTranslate({
        axis: "X",
        space: "world",
        position: [start.x, start.y, start.z],
        deltasPx,
        frustumScale,
      });
      const along = rows.map((row) => pxAlongScreen(env.camera, start, row.pos, new THREE.Vector3(1, 0, 0)));
      for (let i = 0; i < deltasPx.length; i++) {
        expect(Math.abs(along[i] - expected[i])).toBeLessThan(1e-3);
      }
    }
  });

  it("screen-space translate steps are invariant to scene unit scale", () => {
    const deltasPx = [6, 14, 26];
    const expected = deltasPx.map((d) => Math.round(d / 10) * 10);
    const starts = [new THREE.Vector3(0.05, 0.02, -0.03), new THREE.Vector3(5.0, 2.0, -3.0)];
    const runs = starts.map((start) => {
      const { env, rows } = driveTranslate({
        axis: "X",
        space: "world",
        position: [start.x, start.y, start.z],
        deltasPx,
      });
      return rows.map((row) => pxAlongScreen(env.camera, start, row.pos, new THREE.Vector3(1, 0, 0)));
    });
    for (let i = 0; i < deltasPx.length; i++) {
      expect(runs[0][i]).toBeCloseTo(expected[i], 3);
      expect(runs[1][i]).toBeCloseTo(expected[i], 3);
      expect(runs[0][i]).toBeCloseTo(runs[1][i], 3);
    }
  });

  it("screen-space translate world Y leaves x and z untouched", () => {
    const start = new THREE.Vector3(0.137, 0.249, 0.017);
    const deltasPx = [3, 12, 26];
    const { env, rows } = driveTranslate({
      axis: "Y",
      space: "world",
      position: [start.x, start.y, start.z],
      deltasPx,
    });
    for (let i = 0; i < deltasPx.length; i++) {
      const along = pxAlongScreen(env.camera, start, rows[i].pos, new THREE.Vector3(0, 1, 0));
      expect(along).toBeCloseTo(Math.round(deltasPx[i] / 10) * 10, 3);
      expect(rows[i].pos.x).toBeCloseTo(start.x, 4);
      expect(rows[i].pos.z).toBeCloseTo(start.z, 4);
    }
  });

  it("screen-space translate local X with rotZ90 moves along local axis only", () => {
    const start = new THREE.Vector3(0.137, 0.249, 0.017);
    const deltasPx = [4, 14, 28];
    const { env, rows } = driveTranslate({
      axis: "X",
      space: "local",
      position: [start.x, start.y, start.z],
      quaternion: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), 90 * DEG),
      deltasPx,
    });
    for (let i = 0; i < deltasPx.length; i++) {
      const along = pxAlongScreen(env.camera, start, rows[i].pos, new THREE.Vector3(0, 1, 0));
      expect(along).toBeCloseTo(Math.round(deltasPx[i] / 10) * 10, 3);
      expect(rows[i].pos.x).toBeCloseTo(start.x, 4);
      expect(rows[i].pos.z).toBeCloseTo(start.z, 4);
    }
  });

  it("screen-space translate world XY plane snaps dragged axes and leaves z", () => {
    const start = new THREE.Vector3(0.137, 0.249, 0.017);
    const deltasPx = [12, 28];
    const { env, rows } = driveTranslate({
      axis: "XY",
      space: "world",
      position: [start.x, start.y, start.z],
      deltasPx,
      snapPx: 13,
    });
    for (let i = 0; i < deltasPx.length; i++) {
      const pos = rows[i].pos;
      expect(pos.z).toBeCloseTo(start.z, 4);
      const vx = pxAlongScreen(
        env.camera,
        start,
        new THREE.Vector3(pos.x, start.y, start.z),
        new THREE.Vector3(1, 0, 0),
      );
      const vy = pxAlongScreen(
        env.camera,
        start,
        new THREE.Vector3(start.x, pos.y, start.z),
        new THREE.Vector3(0, 1, 0),
      );
      expect(vx).toBeCloseTo(Math.round(vx / 13) * 13, 1);
      expect(vy).toBeCloseTo(Math.round(vy / 13) * 13, 1);
      if (i === deltasPx.length - 1) expect(Math.max(Math.abs(vx), Math.abs(vy))).toBeGreaterThan(0);
    }
  });

  it("snap off translates in exact screen pixels without snapping", () => {
    const start = new THREE.Vector3(0.137, 0.249, 0.017);
    const deltasPx = [7, 15, 25];
    const { env, rows } = driveTranslate({
      axis: "X",
      space: "world",
      position: [start.x, start.y, start.z],
      deltasPx,
      snapPx: 0,
    });
    for (let i = 0; i < deltasPx.length; i++) {
      const along = pxAlongScreen(env.camera, start, rows[i].pos, new THREE.Vector3(1, 0, 0));
      expect(along).toBeCloseTo(deltasPx[i], 2);
      expect(rows[i].pos.y).toBeCloseTo(start.y, 4);
      expect(rows[i].pos.z).toBeCloseTo(start.z, 4);
    }
  });

  it("scale on tiny start 0.05 shrinks through many steps inward and never reaches zero", () => {
    const deltasPx = [0, -5, -10, -15, -20, -30, -50, -80, -120, -200];
    const { rows } = driveScale({
      axis: "X",
      scale: [0.05, 0.05, 0.05],
      deltasPx,
    });
    expectScale(rows[0].scale, 0.05, 0.05, 0.05);
    for (let i = 0; i < rows.length; i++) {
      expect(rows[i].scale.x).toBeGreaterThan(0);
      expect(rows[i].scale.y).toBeCloseTo(0.05, 6);
      expect(rows[i].scale.z).toBeCloseTo(0.05, 6);
      if (i > 0) expect(rows[i].scale.x).toBeLessThanOrEqual(rows[i - 1].scale.x + 1e-9);
    }
    expect(rows[rows.length - 1].scale.x).toBeLessThan(0.05 * 0.5);
  });

  it("scale steps outward and inward from small start are 10% factor steps not +0.1 absolute", () => {
    const start = 0.05;
    const outward = driveScale({
      axis: "X",
      scale: [start, start, start],
      deltasPx: [2, 4, 6, 8, 10, 14, 18, 24, 32, 45, 60],
    });
    const changed = outward.rows.filter((row) => row.scale.x - start > 1e-6);
    expect(changed.length).toBeGreaterThan(0);
    expect(changed[0].scale.x).toBeCloseTo(start * 1.1, 6);
    for (const row of changed) {
      const factor = row.scale.x / start;
      expect(Math.abs(factor * 10 - Math.round(factor * 10))).toBeLessThan(1e-5);
      expect(factor).toBeGreaterThanOrEqual(1);
    }
    const inward = driveScale({
      axis: "X",
      scale: [start, start, start],
      deltasPx: [-5, -12, -20, -35, -60],
    });
    for (const row of inward.rows) {
      expect(row.scale.x).toBeGreaterThan(0);
      expect(row.scale.x).toBeLessThan(start);
      const factor = row.scale.x / start;
      expect(Math.abs(factor * 10 - Math.round(factor * 10))).toBeLessThan(1e-5);
    }
  });

  it("scale step size honors scaleSnap setting (5% steps when scaleSnap = 0.05)", () => {
    const start = 0.05;
    const outward = driveScale({
      axis: "X",
      scale: [start, start, start],
      deltasPx: [2, 4, 6, 8, 10, 15, 20, 30],
      scaleStep: 0.05,
    });
    const changed = outward.rows.filter((row) => row.scale.x - start > 1e-6);
    expect(changed.length).toBeGreaterThan(0);
    expect(changed[0].scale.x).toBeCloseTo(start * 1.05, 5);
    const inward = driveScale({
      axis: "X",
      scale: [start, start, start],
      deltasPx: [-5, -12, -20, -35, -60, -100],
      scaleStep: 0.05,
    });
    for (const row of inward.rows) expect(row.scale.x).toBeGreaterThan(0);
    expect(inward.rows[1].scale.x).toBeLessThan(0.04);
  });

  it("scale inward from start 0.35 reaches clean 0.1 factor steps and clamps without zero or sign flip", () => {
    const start = 0.35;
    const { rows } = driveScale({
      axis: "X",
      scale: [start, start, start],
      deltasPx: [0, -5, -12, -20, -35, -60, -100],
    });
    expect(rows[0].scale.x).toBeCloseTo(start, 6);
    for (let i = 0; i < rows.length; i++) {
      expect(rows[i].scale.x).toBeGreaterThan(0);
      const factor = rows[i].scale.x / start;
      expect(Math.abs(factor * 10 - Math.round(factor * 10))).toBeLessThan(1e-5);
      if (i > 0) expect(rows[i].scale.x).toBeLessThanOrEqual(rows[i - 1].scale.x + 1e-9);
    }
    expect(rows[rows.length - 1].scale.x).toBeLessThanOrEqual(start * 0.2);
  });

  it("rotation snap honors configured degrees (10° default step and 30° custom step via native rotationSnap)", () => {
    const rookQ = new THREE.Quaternion().setFromRotationMatrix(
      new THREE.Matrix4().makeBasis(
        new THREE.Vector3(0, 0, 1),
        new THREE.Vector3(1, 0, 0),
        new THREE.Vector3(0, 1, 0),
      ),
    );
    const sweep = (snapDeg: number): number[] => {
      const env = makeEnv();
      env.gizmo.applySettings({
        space: "world",
        translationSnap: 10,
        rotationSnap: snapDeg * DEG,
        scaleSnap: 0.1,
      });
      env.gizmo.attach(
        new THREE.Matrix4().compose(
          new THREE.Vector3(0.137, 0.249, 0.017),
          rookQ,
          new THREE.Vector3(1, 1, 1),
        ),
        null,
      );
      env.gizmo.controls.mode = "rotate";
      env.gizmo.controls.space = "world";
      const origin = env.proxy.position.clone();
      const sd = screenDir(env.camera, origin, new THREE.Vector3(1, 0, 0));
      const rawDx = -sd.dy;
      const rawDy = sd.dx;
      const len = Math.hypot(rawDx, rawDy);
      const dir = { dx: rawDx / len, dy: rawDy / len };
      const p0 = projectPx(env.camera, origin);
      begin(env, p0.px, p0.py, "X");
      const q0 = env.proxy.quaternion.clone();
      const deltasPx = [1, 10, 20, 30, 45, 60, 80, 100];
      const degs: number[] = [];
      for (let i = 0; i < deltasPx.length; i++) {
        move(env, p0.px + dir.dx * deltasPx[i], p0.py + dir.dy * deltasPx[i]);
        const rel = env.proxy.quaternion.clone().multiply(q0.clone().invert());
        let w = rel.w;
        const v = new THREE.Vector3(rel.x, rel.y, rel.z);
        if (w < 0) {
          w = -w;
          v.negate();
        }
        const deg = (2 * Math.atan2(v.dot(new THREE.Vector3(1, 0, 0)), w)) / DEG;
        const steps = deg / snapDeg;
        expect(Math.abs(steps - Math.round(steps))).toBeLessThan(0.01 / snapDeg);
        degs.push(deg);
      }
      end(env, p0.px + dir.dx * 100, p0.py + dir.dy * 100);
      return degs;
    };
    const tenDeg = sweep(10);
    const thirtyDeg = sweep(30);
    expect(Math.max(...tenDeg.map((d) => Math.abs(d)))).toBeGreaterThan(60);
    expect(Math.max(...thirtyDeg.map((d) => Math.abs(d)))).toBeGreaterThan(60);
  });
});

describe("TransformGizmo focus position and visibility", () => {
  it("anchorWorldPosition returns anchor position in world and isVisible true while attached", () => {
    const gizmo = makeGizmo();
    try {
      const world = new THREE.Matrix4().makeTranslation(0.4, 0.5, 0.6);
      const anchor = new THREE.Vector3(2.5, 1.25, -3);
      gizmo.attach(world, anchor);
      expect(gizmo.isVisible).toBe(true);
      const pos = gizmo.anchorWorldPosition!;
      expect(pos.x).toBeCloseTo(2.5, 6);
      expect(pos.y).toBeCloseTo(1.25, 6);
      expect(pos.z).toBeCloseTo(-3, 6);
      const worldOrigin = new THREE.Vector3().setFromMatrixPosition(world);
      expect(pos.distanceTo(worldOrigin)).toBeGreaterThan(1);
      const p1 = gizmo.anchorWorldPosition!;
      const p2 = gizmo.anchorWorldPosition!;
      expect(p1).not.toBe(p2);
      p1.set(99, 99, 99);
      expect(gizmo.anchorWorldPosition!.x).toBeCloseTo(2.5, 6);
    } finally {
      gizmo.dispose();
    }
  });

  it("anchorWorldPosition tracks proxy position changes after attach", () => {
    const gizmo = makeGizmo();
    try {
      const world = new THREE.Matrix4().makeTranslation(0.4, 0.5, 0.6);
      gizmo.attach(world, new THREE.Vector3(2.5, 1.25, -3));
      const proxy = gizmo.controls.object!;
      proxy.position.set(-1, 2, 3);
      proxy.updateMatrix();
      const pos = gizmo.anchorWorldPosition!;
      expect(pos.x).toBeCloseTo(-1, 6);
      expect(pos.y).toBeCloseTo(2, 6);
      expect(pos.z).toBeCloseTo(3, 6);
    } finally {
      gizmo.dispose();
    }
  });

  it("isVisible false and anchorWorldPosition null when detached or helper hidden", () => {
    const gizmo = makeGizmo();
    try {
      const world = new THREE.Matrix4().makeTranslation(0.4, 0.5, 0.6);
      const anchor = new THREE.Vector3(2.5, 1.25, -3);
      gizmo.attach(world, anchor);
      gizmo.detach();
      expect(gizmo.isVisible).toBe(false);
      expect(gizmo.anchorWorldPosition).toBeNull();
      gizmo.attach(world, anchor);
      expect(gizmo.isVisible).toBe(true);
      gizmo.controls.getHelper().visible = false;
      expect(gizmo.isVisible).toBe(false);
      expect(gizmo.anchorWorldPosition).toBeNull();
      gizmo.controls.getHelper().visible = true;
    } finally {
      gizmo.dispose();
    }
  });
});
