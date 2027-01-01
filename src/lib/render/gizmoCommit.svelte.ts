import * as THREE from "three";
import { TransformGizmo, previewLocalMatrix, type GizmoCommit } from "#lib/render/transformGizmo.js";
import {
  clearTransformWrites,
  composeOpUpdate,
  composeOuterOffsetWrites,
  defaultPreservingWrites,
  evaluateGizmoGate,
  matricesClose,
  readXformOpOrder,
  resetTransformWrites,
  transformWriteTime,
  type GizmoMode,
  type OpWrite,
} from "#lib/render/xformOps.js";
import { getPrimDetails } from "#lib/platform/commands.js";
import { stageState } from "#lib/stage/stageState.svelte.js";
import type { PrimDetails } from "#lib/stage/types.js";
import { renderState } from "#lib/render/renderState.svelte.js";
import { refreshSceneAfterEdit } from "#lib/render/sceneIntegration.js";
import { requestShadowUpdate } from "#lib/three/shadowMapUpdate.js";
import type { RendererKit } from "#lib/three/RendererKit.svelte.js";
import {
  computePivotWorld,
  loadPinnedGizmoSettings,
  saveGizmoSettings,
  snapFieldValues,
  type GizmoSettings,
  type PivotMode,
} from "#lib/render/gizmoSettings.js";
import {
  prototypeWarningText,
  resolveGizmoNodeForPrototype,
  type PrototypeContext,
} from "#lib/render/prototypeGizmo.js";
import {
  collectMultiTargetNodes,
  computeCommonDelta,
  computeMultiTargetLocals,
  meanBBoxCenters,
  meanWorldPositions,
  planMultiGizmoWrites,
} from "#lib/render/multiGizmo.js";
import { resolveGizmoChipMessage } from "#lib/render/gizmoControlsModel.js";

// Transform gizmo editing policy, moved out of the
// viewport component: anchor sync, commit lock + error state and the
// commit math. The Viewport calls these functions synchronously from
// $effect / onMount, so the stage reads inside them stay tracked. The
// gizmo lives with the renderer kit's camera/scene/orbit: drag events
// come off the same canvas, and the orbit disables while a gizmo drag
// is active.

let gizmoViewer: RendererKit | null = null;
let mode: () => GizmoMode = () => "translate";

// The gate logic is pure code in xformOps.ts (Vitest-pinned): a prim
// with no authored xformOpOrder reports identity transforms and stays
// editable, so the create-op path can author the op AND xformOpOrder
// from scratch; only genuinely unsupported stacks disable the gizmo.
export function getGizmoGate() {
  return evaluateGizmoGate(stageState.selectedPath, stageState.details);
}

const initialGizmoSettings: GizmoSettings = loadPinnedGizmoSettings();

export const gizmoPolicy = $state({
  kit: null as TransformGizmo | null,
  error: null as string | null,
  dismissedGateMessage: null as string | null,
  space: initialGizmoSettings.space,
  snapEnabled: initialGizmoSettings.snapEnabled,
  translateSnap: initialGizmoSettings.translateSnap,
  rotateSnapDeg: initialGizmoSettings.rotateSnapDeg,
  scaleSnap: initialGizmoSettings.scaleSnap,
  pivotMode: initialGizmoSettings.pivotMode,
  customPivot: [...initialGizmoSettings.customPivot] as [number, number, number],
  timing: initialGizmoSettings.timing,
  prototypeWarning: null as string | null,
});

let prototypeCtx: PrototypeContext | null = null;
let prototypeCtxForPath: string | null = null;

export function setGizmoPrototypeContext(path: string | null, ctx: PrototypeContext | null): void {
  prototypeCtxForPath = path;
  prototypeCtx = ctx;
  gizmoPolicy.prototypeWarning = prototypeWarningText(ctx);
}

function activeGizmoNode(viewer: RendererKit): THREE.Object3D | null {
  return resolveGizmoNodeForPrototype(
    viewer.selectedNode,
    viewer.loadedGroup,
    stageState.selectedPath,
    prototypeCtx,
    prototypeCtxForPath,
  );
}

function isPrototypeContextActive(): boolean {
  return prototypeCtx !== null && prototypeCtxForPath === stageState.selectedPath;
}

export function saveCurrentGizmoSettings(): void {
  saveGizmoSettings({
    space: gizmoPolicy.space,
    snapEnabled: gizmoPolicy.snapEnabled,
    translateSnap: gizmoPolicy.translateSnap,
    rotateSnapDeg: gizmoPolicy.rotateSnapDeg,
    scaleSnap: gizmoPolicy.scaleSnap,
    pivotMode: gizmoPolicy.pivotMode,
    customPivot: [...gizmoPolicy.customPivot] as [number, number, number],
    timing: gizmoPolicy.timing,
  });
}

function applyGizmoSettingsToKit(): void {
  gizmoPolicy.kit?.applySettings({ space: gizmoPolicy.space, ...snapFieldValues(gizmoPolicy) });
}

export function toggleGizmoSpace(): void {
  gizmoPolicy.space = gizmoPolicy.space === "world" ? "local" : "world";
  saveCurrentGizmoSettings();
  applyGizmoSettingsToKit();
}

export function toggleGizmoSnap(): void {
  gizmoPolicy.snapEnabled = !gizmoPolicy.snapEnabled;
  saveCurrentGizmoSettings();
  applyGizmoSettingsToKit();
}

const FOCUS_GIZMO_TURN_DURATION_MS = 300;

export function focusCameraOnGizmo(): boolean {
  const gizmo = gizmoPolicy.kit;
  const viewer = gizmoViewer;
  if (!gizmo || !viewer || !gizmo.isVisible || gizmo.controls.dragging) return false;
  const world = gizmo.anchorWorldPosition;
  if (!world) return false;
  return viewer.focusCameraOnPoint(world, FOCUS_GIZMO_TURN_DURATION_MS);
}

export function setGizmoPivotMode(mode: PivotMode): void {
  gizmoPolicy.pivotMode = mode;
  saveCurrentGizmoSettings();
}

export function setGizmoCustomPivot(x: number, y: number, z: number): void {
  gizmoPolicy.customPivot = [x, y, z];
  saveCurrentGizmoSettings();
}

export function getGizmoError() {
  return gizmoPolicy.error;
}

export function isGizmoDragging(): boolean {
  return gizmoPolicy.kit?.controls.dragging ?? false;
}

export function dismissGizmoChip(): void {
  gizmoPolicy.error = null;
  gizmoPolicy.dismissedGateMessage = getGizmoGate().message;
}

export function getGizmoMessage(): string | null {
  return resolveGizmoChipMessage(getGizmoError(), getGizmoGate().message, gizmoPolicy.dismissedGateMessage);
}

// The prim's world matrix in VIEWPORT space: the USD world transform
// composed with the loaded group's recentering + up-axis transform.
export function gizmoWorldMatrix(viewer: RendererKit): THREE.Matrix4 | null {
  const details = stageState.details;
  if (!details?.world_transform) return null;
  const world = new THREE.Matrix4().fromArray(details.world_transform);
  const group = viewer.loadedGroup;
  if (group) {
    group.updateMatrixWorld();
    world.premultiply(group.matrixWorld);
  }
  return world;
}

// The gizmo's anchor: the center of the selection's bounding box, i.e.
// the same box the orange selection helper draws. setFromObject yields
// scene-space coordinates, the space gizmoWorldMatrix already works in,
// so the center needs no extra transform.
export function gizmoAnchorCenter(viewer: { selectedNode: THREE.Object3D | null }): THREE.Vector3 | null {
  const node = viewer.selectedNode;
  if (!node) return null;
  const box = new THREE.Box3().setFromObject(node, false);
  return box.isEmpty() ? null : box.getCenter(new THREE.Vector3());
}

// Commit errors clear with the next selection; a fresh anchor snaps the
// proxy back to stage truth (also the failure path: a refused commit
// leaves details unchanged, so the re-anchor undoes the drag).
export function clearGizmoError() {
  const _path = stageState.details?.path;
  gizmoPolicy.error = null;
}

// Attach, re-anchor or detach: called synchronously from the Viewport's
// effect, so every stage read inside is tracked.
export function syncGizmoAnchor(viewer: RendererKit, gizmoMode: GizmoMode) {
  const kit = gizmoPolicy.kit;
  if (!kit) return;
  // An anchor or mode change moves the gizmo drawing without moving a caster.
  requestShadowUpdate();
  // A details refresh can land mid-drag (the pause catch-up): re-attaching
  // then would snap the proxy back and corrupt the commit math.
  if (kit.controls.dragging) return;
  kit.controls.setMode(gizmoMode);
  if (isMultiSelection()) {
    const nodes = latchableMultiNodes(viewer);
    if (nodes) {
      const world = gizmoWorldMatrix(viewer) ?? nodes[0].matrixWorld;
      kit.attach(world, multiPivotAnchor(viewer, nodes));
    } else {
      kit.detach();
    }
    return;
  }
  if (!getGizmoGate().attachable) {
    kit.detach();
    return;
  }
  const world = gizmoWorldMatrix(viewer);
  if (world) {
    kit.attach(world, pivotAnchor(world, gizmoAnchorCenter({ selectedNode: activeGizmoNode(viewer) })));
  }
}

// The anchor for the active pivot mode: the bbox center unchanged for the
// default, else the computed pivot in scene space.
function pivotAnchor(
  worldMatrix: THREE.Matrix4 | null,
  bboxCenter: THREE.Vector3 | null,
): THREE.Vector3 | null {
  if (gizmoPolicy.pivotMode === "bboxCenter") return bboxCenter;
  const arr = computePivotWorld(
    gizmoPolicy.pivotMode,
    worldMatrix ? [worldMatrix.toArray() as number[]] : [],
    [...gizmoPolicy.customPivot] as [number, number, number],
    bboxCenter ? (bboxCenter.toArray() as number[]) : null,
  );
  return new THREE.Vector3(arr[0], arr[1], arr[2]);
}

// Per-frame pose sync (called from the kit's render loop): the selected
// prim keeps animating while details are suppressed, so the pose comes
// from the live node. Skipped mid-drag: the proxy's own drag latch owns
// the pose then, and re-anchoring would corrupt the commit math.
// Scratch for the per-frame box center: attach copies it into the proxy,
// so it never escapes this call.
const frameAnchor = new THREE.Vector3();

// Poses the gizmo from the live node. The anchor is the selection helper's
// box center when it has one: it was computed from this same node a moment
// ago, so reusing it saves a second subtree traversal.
function attachFromNode(viewer: RendererKit, node: THREE.Object3D) {
  const box = viewer.selectionHelper?.box;
  const bbox = box
    ? box.isEmpty()
      ? null
      : box.getCenter(frameAnchor)
    : gizmoAnchorCenter({ selectedNode: node });
  // A synthetic prototype wrapper's matrixWorld lacks the prototype's own local
  // transform, so a prototype selection attaches at the details-based scene world.
  const world = isPrototypeContextActive()
    ? (gizmoWorldMatrix(viewer) ?? node.matrixWorld)
    : node.matrixWorld;
  gizmoPolicy.kit?.attach(world, pivotAnchor(world, bbox));
}

export function frameSyncGizmo(viewer: RendererKit) {
  const kit = gizmoPolicy.kit;
  if (!kit || kit.controls.dragging) return;
  if (isMultiSelection()) {
    const nodes = latchableMultiNodes(viewer);
    if (nodes) {
      kit.attach(gizmoWorldMatrix(viewer) ?? nodes[0].matrixWorld, multiPivotAnchor(viewer, nodes));
    } else {
      kit.detach();
    }
    return;
  }
  const node = activeGizmoNode(viewer);
  if (!node || !getGizmoGate().attachable) {
    // Detach on the closed gate: the anchor effect usually hides the
    // gizmo when the selection clears, but the per-frame sync guarantees
    // it — a closed file, a tab switch or a deselection never leaves the
    // gizmo floating over an empty view.
    kit.detach();
    return;
  }
  // The renderer already refreshed the node's world matrix this frame.
  node.updateWorldMatrix(true, false);
  attachFromNode(viewer, node);
}

// A drag started during playback saw stale details (playback suppresses
// their refresh): pause so the commit's own refresh reads the current
// time instead of the animated pose the drag began from.
function pauseOnDragStart() {
  if (gizmoViewer) gizmoViewer.isPlayingAnim = false;
}

// Plain (non-$state) lock: it is only ever read inside the commit
// handler and is never rendered, so a rune adds nothing there.
let gizmoCommitInFlight = false;

// A commit is not one write: the mode op, its pivot-residual translate and
// xformOpOrder author together. They land in ONE layer transaction, so the
// backend emits one usd-stage-changed event. The viewport listener still
// gates events through gateCommitStageRefresh: the commit owns the one
// refresh of its own, once every write is on the stage.
const deferredStagePaths = new Set<string>();

// The viewport's usd-stage-changed gate: while a commit is in flight the
// event's paths are deferred to the commit's own refresh. Returns true when
// the caller must NOT refresh.
export function gateCommitStageRefresh(paths: string[]): boolean {
  if (!gizmoCommitInFlight) return false;
  for (const path of paths) deferredStagePaths.add(path);
  return true;
}

// The one refresh a commit runs, over whatever its own write deferred (one
// path, normally the prim it authored).
function drainDeferredStagePaths(): string[] {
  const paths = [...deferredStagePaths];
  deferredStagePaths.clear();
  return paths;
}

// The node's frozen local matrix at drag start: the pose a release hands
// back when the commit authors nothing, so a refused or failed commit
// leaves the node at stage truth instead of the previewed pose.
const latchedNodeMatrix = new THREE.Matrix4();
// The loaded group's world matrix at drag start: the stale-drag guard
// compares in raw USD world space, cancelling THIS matrix out of the
// drag-start pose — a recentering rebuild between attach and commit
// legitimately changes the live one.
const latchedGroupMatrix = new THREE.Matrix4();
// Prototype wrappers stay identity while the prototype's transform is folded
// into the instance matrices: preview the wrapper from the latched drag-start
// scene delta instead of the absolute endWorld.
const latchedPrototypeStartWorld = new THREE.Matrix4();
const latchedPrototypeNodeStartWorld = new THREE.Matrix4();
const latchedPrototypeParentWorld = new THREE.Matrix4();
let latchedPrototypePreview = false;
let latchedDragStageId: number | null = null;
let latchedDragPrimPath: string | null = null;
let latchedNode: THREE.Object3D | null = null;
let previewActive = false;

// Multi-selection drag latches: the set of prims and their pre-drag poses.
let latchedMultiPaths: string[] = [];
let latchedMultiNodes: THREE.Object3D[] = [];
let latchedMultiLocalMatrices: number[][] = [];
let latchedMultiParentWorlds: THREE.Matrix4[] = [];
let latchedMultiStartSceneWorlds: number[][] = [];
const latchedMultiStartCommitWorld = new THREE.Matrix4();

function isMultiSelection(): boolean {
  return stageState.selectedPaths.length > 1;
}

function multiTargetNodes(viewer: RendererKit): (THREE.Object3D | null)[] {
  const base = collectMultiTargetNodes(
    stageState.selectedPaths,
    viewer.loadedGroup,
    stageState.selectedPath,
    viewer.selectedNode,
  );
  if (!isPrototypeContextActive()) return base;
  return base.map((node, i) => (stageState.selectedPaths[i] === stageState.selectedPath ? null : node));
}

function latchableMultiNodes(viewer: RendererKit): THREE.Object3D[] | null {
  if (!isMultiSelection()) return null;
  const paths = stageState.selectedPaths;
  const nodes = multiTargetNodes(viewer);
  if (paths.length < 2 || nodes.length !== paths.length || nodes.some((n) => n === null)) return null;
  return nodes as THREE.Object3D[];
}

// The multi-selection pivot in scene space: the configured pivot mode over
// every selected target's world matrix, with the mean of each target's bbox
// center as fallback (matching the single-selection anchor).
function multiPivotAnchor(viewer: RendererKit, nodes: THREE.Object3D[]): THREE.Vector3 {
  viewer.loadedGroup?.updateMatrixWorld();
  const worldMatrices = nodes.map((node) => node.matrixWorld.toArray() as number[]);
  const mean = meanWorldPositions(worldMatrices);
  const selectionNodes = viewer.selectionNodes ?? [];
  const selectionHelpers = viewer.selectionHelpers ?? [];
  const boxes = nodes.map((node, k) => {
    if (selectionHelpers.length > 0) {
      const idx = selectionNodes.length > 0 ? selectionNodes.indexOf(node) : k;
      return idx >= 0 ? selectionHelpers[idx]?.box : undefined;
    }
    return viewer.selectionHelper && viewer.selectedNode === node ? viewer.selectionHelper.box : undefined;
  });
  const point = computePivotWorld(
    gizmoPolicy.pivotMode,
    worldMatrices,
    [...gizmoPolicy.customPivot] as [number, number, number],
    meanBBoxCenters(nodes, boxes) ?? mean,
  );
  return new THREE.Vector3(point[0], point[1], point[2]);
}

function tryLatchMulti(viewer: RendererKit): boolean {
  const resolved = latchableMultiNodes(viewer);
  if (!resolved) return false;
  const paths = [...stageState.selectedPaths];
  viewer.loadedGroup?.updateMatrixWorld();
  latchedMultiPaths = paths;
  latchedMultiNodes = resolved;
  latchedMultiLocalMatrices = resolved.map((node) => node.matrix.toArray() as number[]);
  latchedMultiParentWorlds = resolved.map((node) =>
    node.parent ? node.parent.matrixWorld.clone() : new THREE.Matrix4(),
  );
  latchedMultiStartSceneWorlds = resolved.map((node) => node.matrixWorld.toArray() as number[]);
  return true;
}

function clearMultiLatches(): void {
  latchedMultiPaths = [];
  latchedMultiNodes = [];
  latchedMultiLocalMatrices = [];
  latchedMultiParentWorlds = [];
  latchedMultiStartSceneWorlds = [];
}

function releaseMultiPreviewNodes(keepPose: boolean): void {
  if (latchedMultiPaths.length < 2 || keepPose) return;
  for (let i = 0; i < latchedMultiNodes.length; i++) {
    const node = latchedMultiNodes[i];
    node.matrixAutoUpdate = false;
    node.matrix.fromArray(latchedMultiLocalMatrices[i]);
    node.matrixWorldNeedsUpdate = true;
  }
  requestShadowUpdate();
}

function previewMulti(endWorld: THREE.Matrix4): void {
  const delta = new THREE.Matrix4().fromArray(
    computeCommonDelta(latchedMultiStartCommitWorld.toArray() as number[], endWorld.toArray() as number[]),
  );
  for (let i = 0; i < latchedMultiNodes.length; i++) {
    const node = latchedMultiNodes[i];
    const endScene = delta.clone().multiply(new THREE.Matrix4().fromArray(latchedMultiStartSceneWorlds[i]));
    node.matrixAutoUpdate = false;
    node.matrix.copy(previewLocalMatrix(latchedMultiParentWorlds[i], endScene));
    node.matrixWorldNeedsUpdate = true;
  }
  requestShadowUpdate();
}

// Drag-end bookkeeping: an all-or-nothing commit has two outcomes.
// Authored: the previewed pose equals the committed truth, so keeping it
// is seamless. Refused or failed: nothing landed, so the node goes back to
// its pre-drag stage-truth matrix.
function releasePreviewNode(viewer: RendererKit, keepPose: boolean) {
  if (!previewActive) return;
  previewActive = false;
  latchedPrototypePreview = false;
  const node = latchedNode;
  latchedNode = null;
  if (keepPose) return;
  if (!node) return;
  node.matrixAutoUpdate = false;
  node.matrix.copy(latchedNodeMatrix);
  node.matrixWorldNeedsUpdate = true;
  // The restore moves a caster back: the map holds the dragged pose.
  requestShadowUpdate();
}

// Re-anchor after a drag: stage truth wins, the commit's true end matrix
// is the fallback when details are gone.
function reattach(gizmo: TransformGizmo, viewer: RendererKit, fallback: THREE.Matrix4) {
  const world = gizmoWorldMatrix(viewer) ?? fallback;
  gizmo.attach(world, pivotAnchor(world, gizmoAnchorCenter({ selectedNode: activeGizmoNode(viewer) })));
}

function reattachMulti(gizmo: TransformGizmo, viewer: RendererKit, _fallback: THREE.Matrix4) {
  const nodes = latchableMultiNodes(viewer);
  if (!nodes) {
    gizmo.detach();
    return;
  }
  const world = gizmoWorldMatrix(viewer) ?? nodes[0].matrixWorld;
  gizmo.attach(world, multiPivotAnchor(viewer, nodes));
}

export function initGizmo(viewer: RendererKit, getMode: () => GizmoMode) {
  gizmoViewer = viewer;
  mode = getMode;
  // On a component remount this restores the old component-local state
  // semantics: a fresh commit lock and no stale error message.
  gizmoPolicy.error = null;
  gizmoPolicy.dismissedGateMessage = null;
  gizmoCommitInFlight = false;
  deferredStagePaths.clear();
  // A remount mid-drag leaves a stale latch behind; a fresh mount starts
  // clean, same as the commit lock above.
  previewActive = false;
  latchedPrototypePreview = false;
  latchedDragStageId = null;
  latchedDragPrimPath = null;
  latchedNode = null;
  clearMultiLatches();
  gizmoPolicy.kit = new TransformGizmo(
    viewer.camera,
    viewer.renderer.domElement,
    viewer.scene,
    viewer.controls,
  );
  applyGizmoSettingsToKit();
  gizmoPolicy.kit.onCommit = (commit) => {
    if (latchedMultiPaths.length > 1) {
      return handleMultiGizmoCommit(commit);
    }
    if (isMultiSelection()) {
      if (previewActive) {
        releasePreviewNode(viewer, false);
        if (gizmoPolicy.kit) reattach(gizmoPolicy.kit, viewer, commit.endWorld);
      }
      gizmoPolicy.error = "multi drag skipped — one or more selected prims are not rendered";
      return;
    }
    return handleGizmoCommit(commit);
  };
  // Runs on the gizmo's pointerdown, before TransformControls latches its
  // drag-start pose (see TransformGizmo): the rescan and the re-anchor must
  // be in place by then, or a rotate/scale drag begun during playback
  // pivots on the box center from before the play started.
  gizmoPolicy.kit.onDragStart = () => {
    pauseOnDragStart();
    viewer.refreshSelectionBox();
    clearMultiLatches();
    if (isMultiSelection()) {
      previewActive = false;
      latchedNode = null;
      latchedDragStageId = null;
      latchedDragPrimPath = null;
      if (!tryLatchMulti(viewer)) {
        return;
      }
      const world = gizmoWorldMatrix(viewer) ?? latchedMultiNodes[0].matrixWorld;
      gizmoPolicy.kit?.attach(world, multiPivotAnchor(viewer, latchedMultiNodes));
      latchedMultiStartCommitWorld.copy(world);
      const group = viewer.loadedGroup;
      if (group) {
        group.updateMatrixWorld();
        latchedGroupMatrix.copy(group.matrixWorld);
      } else {
        latchedGroupMatrix.identity();
      }
      return;
    }
    const node = activeGizmoNode(viewer);
    if (node) {
      node.updateWorldMatrix(true, false);
      attachFromNode(viewer, node);
    }
    const group = viewer.loadedGroup;
    if (group) {
      group.updateMatrixWorld();
      latchedGroupMatrix.copy(group.matrixWorld);
    } else {
      latchedGroupMatrix.identity();
    }
    if (node) {
      latchedNode = node;
      latchedNodeMatrix.copy(node.matrix);
      previewActive = true;
      latchedPrototypePreview = false;
      latchedDragStageId = stageState.activeStageId;
      latchedDragPrimPath = stageState.selectedPath;
      if (isPrototypeContextActive() && node.parent) {
        const world = gizmoWorldMatrix(viewer) ?? node.matrixWorld;
        latchedPrototypeStartWorld.copy(world);
        latchedPrototypeNodeStartWorld.copy(node.matrixWorld);
        latchedPrototypeParentWorld.copy(node.parent.matrixWorld);
        latchedPrototypePreview = true;
      }
    } else {
      latchedPrototypePreview = false;
      latchedDragStageId = null;
      latchedDragPrimPath = null;
    }
  };
  gizmoPolicy.kit.onPreview = (endWorld: THREE.Matrix4) => {
    if (latchedMultiPaths.length > 1) {
      previewMulti(endWorld);
      return;
    }
    if (!previewActive) return;
    const node = activeGizmoNode(viewer);
    if (!node?.parent) return;
    node.parent.updateWorldMatrix(true, false);
    node.matrixAutoUpdate = false;
    if (latchedPrototypePreview && latchedNode === node) {
      const delta = endWorld.clone().multiply(latchedPrototypeStartWorld.clone().invert());
      const targetWorld = delta.multiply(latchedPrototypeNodeStartWorld);
      node.matrix.copy(previewLocalMatrix(latchedPrototypeParentWorld, targetWorld));
    } else {
      node.matrix.copy(previewLocalMatrix(node.parent.matrixWorld, endWorld));
    }
    node.matrixWorldNeedsUpdate = true;
    // The dragged prim is a caster moving under a paused playhead.
    requestShadowUpdate();
  };
  viewer.onFrameGizmoSync = () => frameSyncGizmo(viewer);
  // Effects created here run inside the component's initialization
  // (initGizmo is called from onMount), so they live and die with it.
  $effect(() => {
    clearGizmoError();
    gizmoPolicy.dismissedGateMessage = null;
  });
  $effect(() => syncGizmoAnchor(viewer, mode()));
}

export function disposeGizmo() {
  gizmoPolicy.kit?.dispose();
  gizmoPolicy.kit = null;
  clearMultiLatches();
  latchedDragStageId = null;
  latchedDragPrimPath = null;
  if (gizmoViewer) gizmoViewer.onFrameGizmoSync = null;
}

// The op update a desired local matrix composes to. Shared by the drag
// commit and the drag-free entry below.
function composeFor(details: PrimDetails, gizmoMode: GizmoMode, target: number[]) {
  const orderAttribute = details.attributes.find((a) => a.name === "xformOpOrder");
  const order = Array.isArray(orderAttribute?.value.data) ? (orderAttribute!.value.data as string[]) : [];
  // Callers check local_transform before composing.
  return composeOpUpdate({
    mode: gizmoMode,
    order,
    attrs: details.attributes,
    localMatrix: details.local_transform!,
    targetLocalMatrix: target,
  });
}

// One composed op update -> ONE set_attribute_values call, so the whole
// commit is a single layer transaction (one undo entry) and lands all at
// once. Returns the backend error, or null on success.
async function writeOpUpdate(
  writes: OpWrite[],
  opTime: number | null,
  primPath: string,
  stageId: number,
  clearNames: string[] = [],
): Promise<string | null> {
  return stageState.setAttributeValues(
    writes.map((write) => ({
      name: write.name,
      value: { type: write.type, data: write.data },
      // xformOpOrder is uniform: it authors its default, never a time
      // sample.
      time: write.time !== undefined ? write.time : write.name === "xformOpOrder" ? null : opTime,
    })),
    primPath,
    stageId,
    clearNames,
  );
}

async function fetchDefaultDetails(stageId: number, path: string): Promise<PrimDetails> {
  return getPrimDetails(stageId, path, null);
}

// Reset the stack's TRS ops to identity as one undoable write.
export async function resetGizmoTransform(): Promise<void> {
  const details = stageState.details;
  const path = stageState.selectedPath;
  if (!details || !path) {
    gizmoPolicy.error = "no prim selected";
    return;
  }
  const writes = resetTransformWrites(details.attributes);
  if (writes.length === 0) {
    gizmoPolicy.error = "No translate/rotateXYZ/scale ops in this stack — use Clear override instead";
    return;
  }
  const stageId = stageState.activeStageId;
  const opTime: number | null = transformWriteTime(
    renderState.hasAnimated,
    renderState.time ?? 0,
    gizmoPolicy.timing,
  );
  gizmoPolicy.error = null;
  const error = await writeOpUpdate(writes, opTime, path, stageId);
  if (error !== null) {
    gizmoPolicy.error = error;
    return;
  }
  try {
    await stageState.refreshAfterEdit();
  } catch (e) {
    gizmoPolicy.error = typeof e === "string" ? e : String(e);
  }
}

// Clear every local transform override on this edit target as one
// undoable clear batch.
export async function clearGizmoTransformOverride(): Promise<void> {
  const details = stageState.details;
  const path = stageState.selectedPath;
  if (!details || !path) {
    gizmoPolicy.error = "no prim selected";
    return;
  }
  const { clearNames } = clearTransformWrites(details.attributes);
  if (clearNames.length === 0) {
    gizmoPolicy.error = "No local transform ops to clear";
    return;
  }
  const stageId = stageState.activeStageId;
  const opTime: number | null = transformWriteTime(
    renderState.hasAnimated,
    renderState.time ?? 0,
    gizmoPolicy.timing,
  );
  gizmoPolicy.error = null;
  const error = await writeOpUpdate([], opTime, path, stageId, clearNames);
  if (error !== null) {
    gizmoPolicy.error = error;
    return;
  }
  try {
    await stageState.refreshAfterEdit();
  } catch (e) {
    gizmoPolicy.error = typeof e === "string" ? e : String(e);
  }
}

// Absolute local-transform authoring for a prim that no drag owns (the dev
// bridge's transform_object): the drag commit's op composition and writes,
// minus the drag latches. Returns the backend error, or null on success.
export async function authorLocalTransform(
  details: PrimDetails,
  gizmoMode: GizmoMode,
  targetLocalMatrix: number[],
): Promise<string | null> {
  if (!details.local_transform) return "transform stack is not editable";
  const gate = evaluateGizmoGate(details.path, details);
  if (!gate.attachable) return gate.message ?? "transform stack is not editable";
  const result = composeFor(details, gizmoMode, targetLocalMatrix);
  if (!result.ok) return result.error;
  const stageId = stageState.activeStageId;
  // Same unified write-time policy as the drag commit.
  const opTime: number | null = transformWriteTime(
    renderState.hasAnimated,
    renderState.time ?? 0,
    gizmoPolicy.timing,
  );
  let finalWrites = result.writes;
  if (opTime !== null) {
    let defaultDetails: PrimDetails;
    try {
      defaultDetails = await fetchDefaultDetails(stageId, details.path);
    } catch {
      return "could not read default transform values before authoring keyframe";
    }
    finalWrites = defaultPreservingWrites(result.writes, defaultDetails, opTime);
  }
  return writeOpUpdate(finalWrites, opTime, details.path, stageId);
}

// Drag end -> desired USD local matrix -> the op(s) to author. The
// parent/world chain cancels in the start/end ratio, so no ancestor
// walk is needed: L' = L * inv(startWorld) * endWorld.
async function handleGizmoCommit(commit: GizmoCommit) {
  // initGizmo always runs first (onCommit is only wired there), so the
  // captured viewer is never null when a commit fires.
  const viewer = gizmoViewer!;
  const gizmo = gizmoPolicy.kit;
  const gizmoMode = mode();
  if (gizmoCommitInFlight) return;
  gizmoCommitInFlight = true;
  gizmoPolicy.error = null;
  // Only a commit that authored everything may keep the previewed pose.
  let keepPreviewPose = false;
  if (gizmo) gizmo.controls.enabled = false;
  try {
    const commitStageId = stageState.activeStageId;
    const commitPrimPath = stageState.selectedPath;
    // The math must not run on suppressed details: a playback drag, or a
    // grab inside the window after a manual pause, both leave them stale.
    await stageState.refreshSelectedDetails();
    const details = stageState.details;
    if (!details?.local_transform || !details.world_transform) return;
    if (stageState.activeStageId !== commitStageId || details.path !== commitPrimPath) {
      gizmoPolicy.error = "selection changed during the drag; edit not applied";
      if (gizmo) reattach(gizmo, viewer, commit.endWorld);
      return;
    }
    if (
      latchedDragStageId !== null &&
      latchedDragPrimPath !== null &&
      (stageState.activeStageId !== latchedDragStageId || commitPrimPath !== latchedDragPrimPath)
    ) {
      gizmoPolicy.error = "selection changed during the drag; edit not applied";
      if (gizmo) reattach(gizmo, viewer, commit.endWorld);
      return;
    }
    // Defense in depth against a stale details payload: the commit math
    // must run on the same stack the drag started from, or the op writes
    // could delete ops from xformOpOrder (the rotate-revert bug). The
    // comparison runs in RAW USD world space — the one space a full scene
    // rebuild never touches: recentering between attach and commit
    // legitimately changes the loaded group's matrixWorld
    // (sceneIntegration), so the group matrix latched at drag start is
    // cancelled out of the drag pose instead of the live one.
    const freshUSD = new THREE.Matrix4().fromArray(details.world_transform);
    const local = new THREE.Matrix4().fromArray(details.local_transform);
    let target: number[];
    if (isPrototypeContextActive()) {
      const group = viewer.loadedGroup;
      if (group) group.updateMatrixWorld();
      const gNow = group ? group.matrixWorld.clone() : latchedGroupMatrix.clone();
      // Apply the scene drag delta to the fresh world so release matches preview under playback drift.
      const delta = commit.endWorld.clone().multiply(commit.startWorld.clone().invert());
      const freshSceneWorld = gNow.clone().multiply(freshUSD);
      target = local
        .clone()
        .multiply(freshUSD.clone().invert())
        .multiply(gNow.clone().invert())
        .multiply(delta)
        .multiply(freshSceneWorld)
        .toArray() as number[];
    } else {
      const startUSD = latchedGroupMatrix.clone().invert().multiply(commit.startWorld);
      if (!matricesClose(freshUSD.toArray() as number[], startUSD.toArray() as number[])) {
        gizmoPolicy.error = "selection changed during the drag; edit not applied";
        if (gizmo) reattach(gizmo, viewer, commit.endWorld);
        return;
      }
      target = local
        .clone()
        .multiply(commit.startWorld.clone().invert())
        .multiply(commit.endWorld)
        .toArray() as number[];
    }
    if (matricesClose(target, details.local_transform)) {
      if (gizmo) reattach(gizmo, viewer, commit.endWorld);
      return;
    }
    // The write must not follow the live selection: the tree (and the tab
    // bar) stay clickable while it awaits IPC, so a mid-commit selection
    // change would redirect it onto another prim/stage. Pin the drag's prim
    // and stage.
    const primPath = details.path;
    const stageId = commitStageId;
    let finalWrites: OpWrite[];
    let opTime: number | null;
    if (!isPrototypeContextActive() && renderState.hasAnimated) {
      // Animated stage: one outer matrix op at the default time carries the
      // drag delta, so playback runs relative to the dragged pose and no
      // keyframe is touched.
      const outerResult = composeOuterOffsetWrites({
        order: readXformOpOrder(details.attributes),
        attrs: details.attributes,
        currentLocalMatrix: local.toArray() as number[],
        targetLocalMatrix: target,
      });
      if (!outerResult.ok) {
        gizmoPolicy.error = outerResult.error;
        if (gizmo) reattach(gizmo, viewer, commit.endWorld);
        return;
      }
      finalWrites = outerResult.writes;
      opTime = null;
    } else {
      const result = composeFor(details, gizmoMode, target);
      if (!result.ok) {
        gizmoPolicy.error = result.error;
        if (gizmo) reattach(gizmo, viewer, commit.endWorld);
        return;
      }
      // Authoring time (transformWriteTime with gizmoPolicy.timing): on a static stage the op values author at
      // the DEFAULT time — no phantom samples, and the rust caches stay
      // warm across default-time writes.
      // shortcut: stage-level granularity, not per-prim; per-prim when
      // animated stages' static prims feel slow to release
      opTime = transformWriteTime(renderState.hasAnimated, renderState.time ?? 0, gizmoPolicy.timing);
      finalWrites = result.writes;
      if (opTime !== null) {
        let defaultDetails: PrimDetails;
        try {
          defaultDetails = await fetchDefaultDetails(stageId, primPath);
        } catch {
          gizmoPolicy.error = "could not read default transform values before authoring keyframe";
          if (gizmo) reattach(gizmo, viewer, commit.endWorld);
          return;
        }
        finalWrites = defaultPreservingWrites(result.writes, defaultDetails, opTime);
      }
    }
    const error = await writeOpUpdate(finalWrites, opTime, primPath, stageId);
    if (error !== null) {
      gizmoPolicy.error = error;
      if (gizmo) reattach(gizmo, viewer, commit.endWorld);
      return;
    }
    keepPreviewPose = true;
    // Keep commits disabled until fresh details land; a second drag must
    // never compute from the pre-commit local transform.
    await stageState.refreshAfterEdit();
    if (gizmo) reattach(gizmo, viewer, commit.endWorld);
  } finally {
    // The commit's writes deferred their events: one refresh applies the
    // committed end state, and it must land before the controls come back
    // (a second drag never starts from the pre-commit pose). An empty
    // queue means no write landed, so there is nothing to refresh.
    const deferred = drainDeferredStagePaths();
    // A throw here must not strand the commit: the lock it leaves behind
    // keeps the commit gate swallowing every later stage event, and the
    // controls stay disabled. Surface the failure and release either way.
    try {
      if (deferred.length > 0) await refreshSceneAfterEdit(viewer, deferred);
    } catch (e) {
      gizmoPolicy.error = typeof e === "string" ? e : String(e);
    }
    releasePreviewNode(viewer, keepPreviewPose);
    gizmoCommitInFlight = false;
    if (gizmo) gizmo.controls.enabled = true;
  }
}

// Multi-selection drag end: one scenario delta in scene space -> each prim's
// desired local matrix -> one all-or-nothing set_attribute_values_batch (one
// undo entry). Any failed gate/math refuses the whole batch before IPC.
async function handleMultiGizmoCommit(commit: GizmoCommit) {
  const viewer = gizmoViewer!;
  const gizmo = gizmoPolicy.kit;
  if (gizmoCommitInFlight) return;
  gizmoCommitInFlight = true;
  gizmoPolicy.error = null;
  let keepPreviewPose = false;
  if (gizmo) gizmo.controls.enabled = false;
  try {
    const stageId = stageState.activeStageId;
    const paths = [...latchedMultiPaths];
    const failStale = () => {
      gizmoPolicy.error = "selection changed during the drag; edit not applied";
      if (gizmo) reattachMulti(gizmo, viewer, commit.endWorld);
    };
    const currentSelection = [...stageState.selectedPaths].sort();
    const latchedSelection = [...paths].sort();
    const sameSelection =
      currentSelection.length === latchedSelection.length &&
      currentSelection.every((path, i) => path === latchedSelection[i]);
    if (stageId === 0 || paths.length < 2 || !sameSelection) {
      failStale();
      return;
    }
    const fresh = await Promise.all(paths.map((path) => stageState.fetchPrimDetails(path)));
    const stale = fresh.some(
      (details, i) =>
        !details ||
        !details.local_transform ||
        !matricesClose(details.local_transform, latchedMultiLocalMatrices[i]),
    );
    if (stageState.activeStageId !== stageId || stale) {
      failStale();
      return;
    }
    const detailsList = fresh as PrimDetails[];
    const delta = computeCommonDelta(
      commit.startWorld.toArray() as number[],
      commit.endWorld.toArray() as number[],
    );
    const endSceneWorlds = latchedMultiStartSceneWorlds.map(
      (startWorld) =>
        new THREE.Matrix4()
          .fromArray(delta)
          .multiply(new THREE.Matrix4().fromArray(startWorld))
          .toArray() as number[],
    );
    const targetLocals = computeMultiTargetLocals(
      detailsList.map((details) => details.local_transform as number[]),
      latchedMultiStartSceneWorlds,
      endSceneWorlds,
    );
    const planItems: { path: string; details: PrimDetails; targetLocalMatrix: number[] }[] = [];
    for (let i = 0; i < paths.length; i++) {
      const localTransform = detailsList[i].local_transform as number[];
      if (!matricesClose(targetLocals[i], localTransform)) {
        planItems.push({
          path: paths[i],
          details: detailsList[i],
          targetLocalMatrix: targetLocals[i],
        });
      }
    }
    // Nothing moved: skip authoring uncommanded values and dirty layers.
    if (planItems.length === 0) {
      if (gizmo) reattachMulti(gizmo, viewer, commit.endWorld);
      return;
    }
    const opTime: number | null = transformWriteTime(
      renderState.hasAnimated,
      renderState.time ?? 0,
      gizmoPolicy.timing,
    );
    let defaultsMap: Map<string, PrimDetails> | undefined;
    if (opTime !== null) {
      let defaults: PrimDetails[];
      try {
        defaults = await Promise.all(paths.map((p) => fetchDefaultDetails(stageId, p)));
      } catch {
        gizmoPolicy.error = "could not read default transform values before authoring keyframe";
        if (gizmo) reattachMulti(gizmo, viewer, commit.endWorld);
        return;
      }
      defaultsMap = new Map(defaults.map((d, i) => [paths[i], d]));
    }
    const plan = planMultiGizmoWrites(planItems, mode(), opTime, defaultsMap);
    if (!plan.ok) {
      gizmoPolicy.error = plan.error;
      if (gizmo) reattachMulti(gizmo, viewer, commit.endWorld);
      return;
    }
    const error = await stageState.setAttributeValuesBatch(plan.batch, stageId);
    if (error !== null) {
      gizmoPolicy.error = error;
      if (gizmo) reattachMulti(gizmo, viewer, commit.endWorld);
      return;
    }
    keepPreviewPose = true;
    await stageState.refreshAfterEdit();
    if (gizmo) reattachMulti(gizmo, viewer, commit.endWorld);
  } finally {
    const deferred = drainDeferredStagePaths();
    try {
      if (deferred.length > 0) await refreshSceneAfterEdit(viewer, deferred);
    } catch (e) {
      gizmoPolicy.error = typeof e === "string" ? e : String(e);
    }
    releaseMultiPreviewNodes(keepPreviewPose);
    clearMultiLatches();
    gizmoCommitInFlight = false;
    if (gizmo) gizmo.controls.enabled = true;
  }
}
