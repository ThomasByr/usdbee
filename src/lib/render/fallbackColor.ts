import * as THREE from "three";
import type { DependencyMap } from "#lib/state/loadOrchestrator.svelte.js";

export function applyFallbackColor(
  loadedGroup: THREE.Object3D | null,
  dependencies: DependencyMap | null,
  path: string,
  color: string,
): void {
  if (!dependencies) return;

  dependencies[path] = {
    ...dependencies[path],
    resolved: true,
    fallback_color: color,
  };

  if (loadedGroup) {
    const threeColor = new THREE.Color(color);
    const searchName = path.split(/[\\/]/).pop()?.split(".")[0]?.toLowerCase() || "";

    loadedGroup.traverse((child: any) => {
      if (child.isMesh && child.material) {
        const mats = Array.isArray(child.material) ? child.material : [child.material];
        for (const mat of mats) {
          if (searchName !== "" && mat.name && mat.name.toLowerCase().includes(searchName)) {
            mat.color = threeColor;
            mat.needsUpdate = true;
          }
        }
      }
    });
  }
}
