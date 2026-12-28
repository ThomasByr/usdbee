import type { LayerInfo, LayerSaveRequest } from "./types";

export function isUsdaPath(path: string): boolean {
  return path.toLowerCase().endsWith(".usda");
}

export function isUsdzPath(path: string): boolean {
  return path.toLowerCase().endsWith(".usdz");
}

// A layer is savable when its path is filled in; session layers
// additionally need a .usda spelling (the backend re-checks both).
export function isLayerSavable(layer: LayerInfo, path: string): boolean {
  if (path.trim() === "") return false;
  return !layer.is_session || isUsdaPath(path);
}

export function buildLayerSaveRequests(
  dirtyLayers: LayerInfo[],
  paths: Record<string, string>,
): LayerSaveRequest[] {
  return dirtyLayers
    .filter((layer) => isLayerSavable(layer, paths[layer.identifier] ?? ""))
    .map((layer) => ({ identifier: layer.identifier, path: paths[layer.identifier].trim() }));
}
