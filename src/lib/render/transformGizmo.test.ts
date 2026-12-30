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
  }

  function driveTranslate(opts: TranslateOpts) {
    const env = makeEnv(opts.view);
    env.gizmo.applySettings({
      space: opts.space,
      translationSnap: 1,
      rotationSnap: 15 * DEG,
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
  }

  function driveScale(opts: ScaleOpts) {
    const env = makeEnv(opts.view);
    env.gizmo.applySettings({ space: "world", translationSnap: 1, rotationSnap: 15 * DEG, scaleSnap: 0.1 });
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

  it("translate world X snaps delta from fractional start without initial teleport", () => {
    const { rows } = driveTranslate({
      axis: "X",
      space: "world",
      position: [0.137, 0.249, 0.017],
      deltasPx: [0.5, 20, 36, 48, 100],
    });
    expectPos(rows[0].pos, 0.137, 0.249, 0.017);
    expectPos(rows[1].pos, 0.137, 0.249, 0.017);
    expectPos(rows[2].pos, 0.137, 0.249, 0.017);
    expectPos(rows[3].pos, 1.137, 0.249, 0.017);
    expectPos(rows[4].pos, 1.137, 0.249, 0.017);
  });

  it("translate world Y keeps x/z and snaps from start", () => {
    const { rows } = driveTranslate({
      axis: "Y",
      space: "world",
      position: [0.137, 0.249, 0.017],
      deltasPx: [10, 30, 60],
    });
    expectPos(rows[0].pos, 0.137, 0.249, 0.017);
    expectPos(rows[1].pos, 0.137, 0.249, 0.017);
    expectPos(rows[2].pos, 0.137, 1.249, 0.017);
  });

  it("translate local X with rotZ90 snaps along local axis only", () => {
    const { rows } = driveTranslate({
      axis: "X",
      space: "local",
      position: [0.137, 0.249, 0.017],
      quaternion: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), 90 * DEG),
      deltasPx: [10, 30, 45],
    });
    expectPos(rows[0].pos, 0.137, 0.249, 0.017);
    expectPos(rows[1].pos, 0.137, 0.249, 0.017);
    expectPos(rows[2].pos, 0.137, 1.249, 0.017);
  });

  it("translate local X with RookQ snaps along local axis only", () => {
    const rookQ = new THREE.Quaternion().setFromRotationMatrix(
      new THREE.Matrix4().makeBasis(
        new THREE.Vector3(0, 0, 1),
        new THREE.Vector3(1, 0, 0),
        new THREE.Vector3(0, 1, 0),
      ),
    );
    const { rows } = driveTranslate({
      axis: "X",
      space: "local",
      position: [-0.2188, 0.0172, 0.2196],
      quaternion: rookQ,
      deltasPx: [10, 30, 45],
    });
    expectPos(rows[0].pos, -0.2188, 0.0172, 0.2196);
    expectPos(rows[1].pos, -0.2188, 0.0172, 0.2196);
    expectPos(rows[2].pos, -0.2188, 0.0172, 1.2196);
  });

  it("translate world XY snaps both dragged axes and leaves z", () => {
    const { rows } = driveTranslate({
      axis: "XY",
      space: "world",
      position: [0.137, 0.249, 0.017],
      deltasPx: [20, 60],
    });
    expectPos(rows[0].pos, 0.137, 0.249, 0.017);
    expectPos(rows[1].pos, 1.137, 1.249, 0.017);
  });

  it("scale X small start 0.05 does not double on first move and steps additively", () => {
    const { rows } = driveScale({
      axis: "X",
      scale: [0.05, 0.05, 0.05],
      deltasPx: [1, 5, 20, 60],
    });
    expectScale(rows[0].scale, 0.05, 0.05, 0.05);
    expectScale(rows[1].scale, 0.05, 0.05, 0.05);
    expectScale(rows[2].scale, 0.05, 0.05, 0.05);
    expectScale(rows[3].scale, 0.15, 0.05, 0.05);
  });

  it("scale inward never reaches zero or flips sign", () => {
    const { rows } = driveScale({
      axis: "X",
      scale: [0.05, 0.05, 0.05],
      deltasPx: [-20, -60, -200],
    });
    expectScale(rows[0].scale, 0.05, 0.05, 0.05);
    expectScale(rows[1].scale, 0.05, 0.05, 0.05);
    for (const row of rows) {
      expect(row.scale.x).toBeGreaterThan(0);
      expect(row.scale.y).toBeGreaterThan(0);
      expect(row.scale.z).toBeGreaterThan(0);
    }
    expect(rows[2].scale.x).toBeCloseTo(0.05, 4);
  });

  it("scale rotated XY snaps each dragged component and leaves z", () => {
    const { rows } = driveScale({
      axis: "XY",
      scale: [0.137, 0.249, 0.53],
      quaternion: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), 30 * DEG),
      deltasPx: [5, 10, 20],
    });
    expectScale(rows[0].scale, 0.137, 0.249, 0.53);
    expectScale(rows[1].scale, 0.137, 0.349, 0.53);
    expectScale(rows[2].scale, 0.237, 0.349, 0.53);
  });

  it("rotation keeps exact native 15 degree snap", () => {
    const env = makeEnv();
    env.gizmo.applySettings({ space: "world", translationSnap: 1, rotationSnap: 15 * DEG, scaleSnap: 0.1 });
    const rookQ = new THREE.Quaternion().setFromRotationMatrix(
      new THREE.Matrix4().makeBasis(
        new THREE.Vector3(0, 0, 1),
        new THREE.Vector3(1, 0, 0),
        new THREE.Vector3(0, 1, 0),
      ),
    );
    env.gizmo.attach(
      new THREE.Matrix4().compose(new THREE.Vector3(0.137, 0.249, 0.017), rookQ, new THREE.Vector3(1, 1, 1)),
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
    const expectedDeg = [0, 15, 30, 30, 60, 75, 105, 120];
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
      expect(Math.abs(deg - expectedDeg[i])).toBeLessThan(0.01);
      degs.push(deg);
    }
    end(env, p0.px + dir.dx * 100, p0.py + dir.dy * 100);
    expect(Math.max(...degs.map((d) => Math.abs(d)))).toBeGreaterThan(60);
  });

  it("anchored translate preview and commit match at snapped pose", () => {
    const env = makeEnv();
    env.gizmo.applySettings({ space: "world", translationSnap: 1, rotationSnap: 15 * DEG, scaleSnap: 0.1 });
    const world = new THREE.Matrix4().compose(
      new THREE.Vector3(0.137, 0.249, 0.017),
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 90 * DEG),
      new THREE.Vector3(1, 1, 1),
    );
    const anchor = new THREE.Vector3(0.5, 0.6, 0.7);
    env.gizmo.attach(world, anchor);
    env.gizmo.controls.mode = "translate";
    env.gizmo.controls.space = "world";
    const origin = env.proxy.position.clone();
    const sd = screenDir(env.camera, origin, new THREE.Vector3(1, 0, 0));
    const p0 = projectPx(env.camera, origin);
    const onPreview = vi.fn();
    const onCommit = vi.fn();
    env.gizmo.onPreview = onPreview;
    env.gizmo.onCommit = onCommit;
    begin(env, p0.px, p0.py, "X");

    move(env, p0.px + sd.dx * 20, p0.py + sd.dy * 20);
    expect(onPreview.mock.calls.length).toBeGreaterThan(0);
    const previewAt20 = onPreview.mock.calls[onPreview.mock.calls.length - 1][0] as THREE.Matrix4;
    close(previewAt20, world, 4);
    expectPos(env.proxy.position, 0.5, 0.6, 0.7);

    move(env, p0.px + sd.dx * 60, p0.py + sd.dy * 60);
    expectPos(env.proxy.position, 1.5, 0.6, 0.7);
    const previewAt60 = onPreview.mock.calls[onPreview.mock.calls.length - 1][0] as THREE.Matrix4;
    close(previewAt60, translation(1, 0, 0).multiply(world), 5);

    end(env, p0.px + sd.dx * 60, p0.py + sd.dy * 60);
    expect(onCommit).toHaveBeenCalledTimes(1);
    const commit = onCommit.mock.calls[0][0] as { startWorld: THREE.Matrix4; endWorld: THREE.Matrix4 };
    expectPos(new THREE.Vector3().setFromMatrixPosition(commit.startWorld), 0.137, 0.249, 0.017);
    expectPos(new THREE.Vector3().setFromMatrixPosition(commit.endWorld), 1.137, 0.249, 0.017);
    close(previewAt60, commit.endWorld, 5);
  });
});
