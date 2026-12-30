import * as THREE from "three";
import type { RenderNode } from "#lib/stage/types.js";

export const PICK_DRAG_THRESHOLD_PX = 5;

export interface PickHitTarget {
  path: string;
  renderNodePath: string;
  instanceId: number | null;
}

export type SelectionModifier = "mod" | "alt";

export function isClickNotDrag(dx: number, dy: number, button: number, overGizmo: boolean): boolean {
  return button === 0 && !overGizmo && Math.hypot(dx, dy) < PICK_DRAG_THRESHOLD_PX;
}

export function pointerToNdc(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
): [number, number] {
  const width = rect.width || 1;
  const height = rect.height || 1;
  return [((clientX - rect.left) / width) * 2 - 1, -((clientY - rect.top) / height) * 2 + 1];
}

export function resolveRenderPathFromObject(
  obj: THREE.Object3D | null,
  loadedGroup: THREE.Object3D,
): string | null {
  let cur: THREE.Object3D | null = obj;
  while (cur && cur !== loadedGroup) {
    if (cur.name.startsWith("/")) {
      let ancestor: THREE.Object3D | null = cur;
      while (ancestor && ancestor !== loadedGroup) ancestor = ancestor.parent;
      return ancestor === loadedGroup ? cur.name : null;
    }
    cur = cur.parent;
  }
  return null;
}

function collectManifestByPath(manifest: RenderNode[]): Map<string, RenderNode> {
  const byPath = new Map<string, RenderNode>();
  const stack = [...manifest];
  while (stack.length > 0) {
    const node = stack.pop()!;
    byPath.set(node.path, node);
    if (node.children?.length) stack.push(...node.children);
  }
  return byPath;
}

export function instancerAncestorForRenderPath(renderPath: string, manifest: RenderNode[]): string | null {
  const segments = renderPath.split("/").filter(Boolean);
  const protoIndex = segments.findIndex((segment) => segment.startsWith("__proto_"));
  if (protoIndex > 0) return "/" + segments.slice(0, protoIndex).join("/");
  const byPath = collectManifestByPath(manifest);
  for (let end = segments.length; end >= 1; end--) {
    const path = "/" + segments.slice(0, end).join("/");
    const node = byPath.get(path);
    if (node?.prototype_paths && node.prototype_paths.length > 0) return node.path;
  }
  return null;
}

export function targetForRenderPath(
  renderPath: string,
  manifest: RenderNode[],
  preferInstanceRoot: boolean,
  instanceId: number | null = null,
): PickHitTarget | null {
  const instancer = instancerAncestorForRenderPath(renderPath, manifest);
  if (instancer) return { path: instancer, renderNodePath: renderPath, instanceId };
  const node = collectManifestByPath(manifest).get(renderPath);
  if (!node) return null;
  const path = preferInstanceRoot && node.instance_root ? node.instance_root : node.path;
  return { path, renderNodePath: renderPath, instanceId };
}

function isVisibleInHierarchy(obj: THREE.Object3D, loadedGroup: THREE.Object3D): boolean {
  let cur: THREE.Object3D | null = obj;
  while (cur) {
    if (!cur.visible) return false;
    if (cur === loadedGroup) return true;
    cur = cur.parent;
  }
  return false;
}

export function firstPickableIntersection(
  intersects: THREE.Intersection[],
  loadedGroup: THREE.Object3D,
): { renderPath: string; instanceId: number | null } | null {
  for (const hit of intersects) {
    if (!(hit.object instanceof THREE.Mesh)) continue;
    if (!isVisibleInHierarchy(hit.object, loadedGroup)) continue;
    const renderPath = resolveRenderPathFromObject(hit.object, loadedGroup);
    if (!renderPath) continue;
    return { renderPath, instanceId: typeof hit.instanceId === "number" ? hit.instanceId : null };
  }
  return null;
}

export function isSelectionModifierHeld(
  e: { ctrlKey: boolean; metaKey: boolean; altKey: boolean },
  modifier: SelectionModifier,
): boolean {
  return modifier === "alt" ? e.altKey && !e.ctrlKey && !e.metaKey : (e.ctrlKey || e.metaKey) && !e.altKey;
}

export function isPickClick(
  dx: number,
  dy: number,
  button: number,
  overGizmo: boolean,
  modifierHeld: boolean,
): boolean {
  return isClickNotDrag(dx, dy, button, overGizmo) && modifierHeld;
}

export interface PickReleaseInput {
  downX: number;
  downY: number;
  upX: number;
  upY: number;
  button: number;
  overGizmoAtDown: boolean;
  overGizmoAtUp: boolean;
  modifierHeldAtDown: boolean;
  modifierHeldAtUp: boolean;
}

// A gizmo release must stay a gizmo release even when TransformControls clears
// its axis before the viewport pointerup listener runs.
export function isPickReleaseClick(release: PickReleaseInput): boolean {
  return isPickClick(
    release.upX - release.downX,
    release.upY - release.downY,
    release.button,
    release.overGizmoAtDown || release.overGizmoAtUp,
    release.modifierHeldAtDown && release.modifierHeldAtUp,
  );
}

export function shouldClearSelectionFromTreeClick(
  insideRow: boolean,
  offsetX: number,
  clientWidth: number,
): boolean {
  return !insideRow && offsetX < clientWidth;
}

export function pickStillCurrent(
  seq: number,
  latestSeq: number,
  stageId: number,
  currentStageId: number,
  selectionAtStart: string | null,
  currentSelection: string | null,
): boolean {
  return seq === latestSeq && stageId === currentStageId && selectionAtStart === currentSelection;
}
