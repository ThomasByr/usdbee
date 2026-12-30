import * as THREE from "three";
import type { RenderNode } from "#lib/stage/types.js";

export interface PrototypeContext {
  instancerPath: string;
  prototypePath: string;
  prototypeTreePath: string;
  protoIndex: number;
  instanceCount: number;
}

export function findPrototypeContext(primPath: string, manifest: RenderNode[]): PrototypeContext | null {
  const queue: RenderNode[] = [...manifest];
  let best: PrototypeContext | null = null;
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i];
    queue.push(...node.children);
    const prototypePaths = node.prototype_paths;
    if (!prototypePaths || prototypePaths.length === 0) continue;
    for (let protoIndex = 0; protoIndex < prototypePaths.length; protoIndex++) {
      const pp = prototypePaths[protoIndex];
      if (!pp) continue;
      const slash = pp.lastIndexOf("/");
      const leaf = slash >= 0 ? pp.slice(slash + 1) : pp;
      const bases = [...new Set([pp, `${node.path}/${leaf}`])];
      for (const base of bases) {
        if (primPath !== base && !primPath.startsWith(`${base}/`)) continue;
        if (best === null || base.length > best.prototypeTreePath.length) {
          best = {
            instancerPath: node.path,
            prototypePath: pp,
            prototypeTreePath: base,
            protoIndex,
            instanceCount: node.prototype_instance_counts?.[protoIndex] ?? 0,
          };
        }
      }
    }
  }
  return best;
}

export function representativeRenderPath(primPath: string, ctx: PrototypeContext): string {
  return `${ctx.instancerPath}/__proto_${ctx.protoIndex}${primPath.slice(ctx.prototypeTreePath.length)}`;
}

export function prototypeWarningText(ctx: PrototypeContext | null): string | null {
  if (!ctx) return null;
  return (
    "Prototype edit — affects " +
    ctx.instanceCount +
    " instance" +
    (ctx.instanceCount === 1 ? "" : "s") +
    " of " +
    ctx.prototypePath
  );
}

export function isSyntheticPrototypePath(path: string): boolean {
  return path.split("/").some((segment) => segment.startsWith("__proto_"));
}

export function targetLocalForPrototypeDelta(
  localTransform: number[],
  startRepScene: number[],
  endRepScene: number[],
): number[] {
  return new THREE.Matrix4()
    .fromArray(localTransform)
    .multiply(new THREE.Matrix4().fromArray(startRepScene).invert())
    .multiply(new THREE.Matrix4().fromArray(endRepScene))
    .toArray();
}

export function resolveGizmoNodeForPrototype(
  viewerSelectedNode: THREE.Object3D | null,
  loadedGroup: THREE.Object3D | null,
  selectedPath: string | null,
  ctx: PrototypeContext | null,
  ctxPath: string | null,
): THREE.Object3D | null {
  if (selectedPath && ctx && ctxPath === selectedPath) {
    return loadedGroup?.getObjectByName(representativeRenderPath(selectedPath, ctx)) ?? null;
  }
  return viewerSelectedNode;
}
