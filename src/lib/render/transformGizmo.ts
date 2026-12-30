// Viewport transform gizmo (Phase 3, Task 4). A scene-root proxy object
// carries the selected prim's world transform (decomposed into
// position/quaternion/scale so TransformControls can drag it); on drag
// end the host receives the proxy's start/end world matrices and authors
// through Task 1's set_attribute_value command (the delta -> op math lives
// in xformOps.ts). The proxy never IS the scene node: USD is the source
// of truth and the round trip re-anchors it after every refresh.
//
import * as THREE from "three";
import { TransformControls } from "three/addons/controls/TransformControls.js";
import { requestShadowUpdate } from "#lib/three/shadowMapUpdate.js";

export interface GizmoCommit {
  // The prim's true world matrices at drag start (the anchor pose) and
  // drag end: the visible proxy pose plus the anchor-offset correction.
  // The host derives the desired USD local matrix from their ratio —
  // every parent/world transform (up-axis rotation, scene recentering)
  // cancels out.
  startWorld: THREE.Matrix4;
  endWorld: THREE.Matrix4;
}

// The proxy can sit away from the prim's origin (at the selection's bbox
// center), so a proxy pose is not the prim's world matrix. This maps one
// back: C = inv(proxyPose) * world, and true = proxyPose * C.
// shortcut: shear in a prim's composed world transform is dropped by the
// position/quaternion/scale decomposition; the correction below absorbs it
// for the commit math, but the drawn proxy still cannot show shear.
export function gizmoCorrection(proxyMatrix: THREE.Matrix4, worldMatrix: THREE.Matrix4): THREE.Matrix4 {
  return proxyMatrix.clone().invert().multiply(worldMatrix);
}

// The node's local matrix for a desired world pose: preview applies this
// to the frozen node matrix, mirroring the commit's world->local ratio.
export function previewLocalMatrix(parentWorld: THREE.Matrix4, endWorld: THREE.Matrix4): THREE.Matrix4 {
  return endWorld.clone().premultiply(parentWorld.clone().invert());
}

export class TransformGizmo {
  readonly controls: TransformControls;
  private readonly domElement: HTMLElement;
  private readonly proxy = new THREE.Object3D();
  private readonly anchor = new THREE.Matrix4();
  private readonly correction = new THREE.Matrix4();
  private translationSnap = 0;
  private scaleSnap = 0;
  private readonly dragStartPosition = new THREE.Vector3();
  private readonly dragStartQuaternion = new THREE.Quaternion();
  private readonly dragStartScale = new THREE.Vector3(1, 1, 1);
  private dragStartLatched = false;
  onCommit: ((commit: GizmoCommit) => void) | null = null;
  // Fired on the gizmo's pointerdown, before TransformControls latches its
  // drag-start pose: the host pauses playback and re-anchors the proxy here
  // so the latch reads the current pose, not one frozen by playback.
  onDragStart: (() => void) | null = null;
  // Removes the document-level drag-start listener on dispose.
  private readonly removeDragStartListener: () => void;
  // Fired continuously while a drag is active, with the same endWorld the
  // commit would compute: the host previews the prim's node at that pose.
  onPreview: ((endWorld: THREE.Matrix4) => void) | null = null;

  constructor(
    camera: THREE.Camera,
    domElement: HTMLElement,
    scene: THREE.Scene,
    orbit: { enabled: boolean },
  ) {
    this.proxy.name = "usdbee-gizmo-proxy";
    scene.add(this.proxy);
    this.domElement = domElement;
    this.controls = new TransformControls(camera, domElement);
    // Hover highlights, mode switches and attach/detach change the gizmo drawing.
    this.controls.addEventListener("change", () => requestShadowUpdate());
    this.controls.attach(this.proxy);
    scene.add(this.controls.getHelper());
    // TransformControls' own pointerdown listener sits on the same element
    // and must not run first: it snapshots the proxy pose (positionStart,
    // pointStart) that a drag is measured from. Capture on the document
    // runs before any target-phase listener, whatever its capture flag.
    const beforeDragStart = (event: PointerEvent) => {
      if (event.button !== 0 || event.target !== domElement || this.controls.axis === null) return;
      this.onDragStart?.();
    };
    const doc = domElement.ownerDocument;
    doc?.addEventListener("pointerdown", beforeDragStart, true);
    this.removeDragStartListener = () => doc?.removeEventListener("pointerdown", beforeDragStart, true);
    // The camera orbit must not fight the gizmo drag.
    this.controls.addEventListener("dragging-changed", (event: any) => {
      orbit.enabled = !event.value;
      if (event.value) {
        this.proxy.updateMatrixWorld();
        this.anchor.copy(this.proxy.matrixWorld);
        this.dragStartPosition.copy(this.proxy.position);
        this.dragStartQuaternion.copy(this.proxy.quaternion);
        this.dragStartScale.copy(this.proxy.scale);
        this.dragStartLatched = true;
      } else {
        this.proxy.updateMatrixWorld();
        // proxy pose * correction = the prim's true world matrix, so
        // translate drags move by the dragged delta and rotate drags spin
        // the prim about the visible (bbox) center.
        this.onCommit?.({
          startWorld: this.anchor.clone().multiply(this.correction),
          endWorld: this.proxy.matrixWorld.clone().multiply(this.correction),
        });
        this.dragStartLatched = false;
      }
    });
    // objectChange fires continuously mid-drag: the host moves the prim's
    // node with the knob instead of waiting for the drag to end.
    this.controls.addEventListener("objectChange", () => {
      if (!this.controls.dragging) return;
      this.snapProxyPose();
      this.proxy.updateMatrixWorld();
      if (!this.onPreview) return;
      this.onPreview(this.proxy.matrixWorld.clone().multiply(this.correction));
    });
  }

  // Places the proxy at the prim's world transform (host computes it from
  // details.world_transform composed with the loaded group's matrix) and
  // shows the gizmo. An anchor (the selection's bbox center) moves the
  // knob there while rotation/scale still come from worldMatrix. Also
  // used to re-anchor after commits and refreshes.
  attach(worldMatrix: THREE.Matrix4, anchor?: THREE.Vector3 | null): void {
    worldMatrix.decompose(this.proxy.position, this.proxy.quaternion, this.proxy.scale);
    if (anchor) this.proxy.position.copy(anchor);
    this.proxy.updateMatrix();
    this.correction.copy(gizmoCorrection(this.proxy.matrix, worldMatrix));
    // The per-frame sync re-poses the proxy every frame; the attach call
    // reloads controls state, so keep it off the steady path.
    if (this.controls.object !== this.proxy) this.controls.attach(this.proxy);
  }

  applySettings(opts: {
    space: "world" | "local";
    translationSnap: number;
    rotationSnap: number;
    scaleSnap: number;
  }): void {
    this.controls.setSpace(opts.space);
    // Native translate/scale snap rounds absolute poses; snap screen-space translate and relative scale deltas ourselves.
    this.controls.setTranslationSnap(0);
    this.controls.setScaleSnap(0);
    this.controls.setRotationSnap(opts.rotationSnap);
    this.translationSnap = opts.translationSnap || 0;
    this.scaleSnap = opts.scaleSnap || 0;
  }

  private projectToPx(v: THREE.Vector3): { x: number; y: number } {
    const cam = this.controls.camera;
    cam.updateMatrixWorld();
    const rect = this.domElement.getBoundingClientRect?.();
    const w = rect && rect.width > 0 ? rect.width : this.domElement.clientWidth || 1;
    const h = rect && rect.height > 0 ? rect.height : this.domElement.clientHeight || 1;
    const ndc = v.clone().project(cam);
    return { x: ((ndc.x + 1) / 2) * w, y: ((1 - ndc.y) / 2) * h };
  }

  private snapProxyPose(): void {
    if (!this.dragStartLatched) return;
    const axis = this.controls.axis;
    if (!axis) return;
    if (this.controls.mode === "translate" && this.translationSnap > 0) {
      // Screen-pixel steps along each dragged axis, measured from drag-start position.
      // TransformControls overwrites proxy.position from its own _positionStart before
      // dispatching objectChange, so this raw delta never feeds back snapped values.
      const snapPx = this.translationSnap;
      const local = this.controls.space === "local" && axis !== "XYZ";
      const rawDelta = this.proxy.position.clone().sub(this.dragStartPosition);
      const p0 = this.projectToPx(this.dragStartPosition);
      const snapped = new THREE.Vector3();
      for (const [letter, basis] of [
        ["X", new THREE.Vector3(1, 0, 0)],
        ["Y", new THREE.Vector3(0, 1, 0)],
        ["Z", new THREE.Vector3(0, 0, 1)],
      ] as const) {
        if (!axis.includes(letter)) continue;
        const dir = basis.clone();
        if (local) dir.applyQuaternion(this.dragStartQuaternion);
        dir.normalize();
        const endPx = this.projectToPx(this.dragStartPosition.clone().add(dir));
        const pxPerUnit = Math.hypot(endPx.x - p0.x, endPx.y - p0.y);
        if (pxPerUnit < 1e-4) continue;
        const pxAlong = rawDelta.dot(dir) * pxPerUnit;
        const snappedPx = Math.round(pxAlong / snapPx) * snapPx;
        snapped.addScaledVector(dir, snappedPx / pxPerUnit);
      }
      this.proxy.position.copy(this.dragStartPosition).add(snapped);
    } else if (this.controls.mode === "scale" && this.scaleSnap > 0) {
      // Relative factor steps around 1.0 of drag-start scale; never reaches zero or flips sign.
      const stepSize = this.scaleSnap;
      const minFactor = Math.min(0.1, stepSize);
      const next = this.proxy.scale.clone();
      for (const [c, letter] of [
        ["x", "X"],
        ["y", "Y"],
        ["z", "Z"],
      ] as const) {
        if (!axis.includes(letter)) continue;
        const start = this.dragStartScale[c];
        if (Math.abs(start) < 1e-8) continue;
        const rawFactor = next[c] / start;
        const step = Math.round((rawFactor - 1) / stepSize);
        const factor = Math.max(minFactor, 1 + step * stepSize);
        next[c] = start * factor;
      }
      this.proxy.scale.copy(next);
    }
  }

  get isHoveringAxis(): boolean {
    return this.controls.axis != null;
  }

  get isVisible(): boolean {
    return this.controls.object === this.proxy && this.controls.getHelper().visible;
  }

  get anchorWorldPosition(): THREE.Vector3 | null {
    if (!this.isVisible) return null;
    this.proxy.updateWorldMatrix(true, false);
    return this.proxy.getWorldPosition(new THREE.Vector3());
  }

  detach(): void {
    this.controls.detach();
  }

  dispose(): void {
    this.removeDragStartListener();
    this.controls.detach();
    this.controls.dispose();
    this.proxy.removeFromParent();
  }
}
