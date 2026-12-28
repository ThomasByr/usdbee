import type { LayerInfo, LayerSaveRequest } from "./types";

export function defaultLayerSavePath(layer: LayerInfo): string {
  return layer.is_session ? "" : (layer.original_path ?? layer.identifier);
}

export function mergeDefaultSavePaths(
  dirtyLayers: LayerInfo[],
  paths: Record<string, string>,
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const layer of dirtyLayers) {
    const existing = paths[layer.identifier];
    next[layer.identifier] = existing !== undefined ? existing : defaultLayerSavePath(layer);
  }
  return next;
}

export function isUsdaPath(path: string | undefined): boolean {
  return (path ?? "").toLowerCase().endsWith(".usda");
}

export function isUsdzPath(path: string | undefined): boolean {
  return (path ?? "").toLowerCase().endsWith(".usdz");
}

// A layer is savable when its path is filled in; session layers
// additionally need a .usda spelling (the backend re-checks both).
export function isLayerSavable(layer: LayerInfo, path: string | undefined): boolean {
  if ((path ?? "").trim() === "") return false;
  return !layer.is_session || isUsdaPath(path);
}

export function buildLayerSaveRequests(
  dirtyLayers: LayerInfo[],
  paths: Record<string, string>,
): LayerSaveRequest[] {
  return dirtyLayers
    .filter((layer) => isLayerSavable(layer, paths[layer.identifier]))
    .map((layer) => ({ identifier: layer.identifier, path: (paths[layer.identifier] ?? "").trim() }));
}
