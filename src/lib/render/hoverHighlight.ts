import * as THREE from "three";

export const HOVER_TINT_HEX = 0xffb000;
export const HOVER_TINT_INTENSITY = 0.45;

export function tintHoverMaterial(
  source: THREE.Material,
  colorHex: number = HOVER_TINT_HEX,
  intensity: number = HOVER_TINT_INTENSITY,
): THREE.Material {
  const clone = source.clone();
  if (clone instanceof THREE.MeshStandardMaterial) {
    clone.emissiveMap = null;
    clone.emissive.setHex(colorHex);
    clone.emissiveIntensity = intensity;
    clone.needsUpdate = true;
  } else if (clone instanceof THREE.MeshBasicMaterial) {
    clone.color.lerp(new THREE.Color(colorHex), 0.6);
  }
  return clone;
}

interface TintEntry {
  mesh: THREE.Mesh;
  original: THREE.Material | THREE.Material[];
  tinted: THREE.Material | THREE.Material[];
}

export function createSurfaceTintApplier(
  colorHex: number = HOVER_TINT_HEX,
  intensity: number = HOVER_TINT_INTENSITY,
): {
  apply(target: THREE.Object3D | null): boolean;
  clear(): boolean;
  activeTarget(): THREE.Object3D | null;
} {
  let current: THREE.Object3D | null = null;
  let entries: TintEntry[] = [];

  const apply = (target: THREE.Object3D | null): boolean => {
    if (target === current) return false;
    for (const entry of entries) {
      entry.mesh.material = entry.original;
      if (Array.isArray(entry.tinted)) {
        for (const material of entry.tinted) material.dispose();
      } else {
        entry.tinted.dispose();
      }
    }
    entries = [];
    current = null;
    if (target) {
      target.traverse((obj) => {
        if (!(obj instanceof THREE.Mesh)) return;
        const original = obj.material;
        const tinted = Array.isArray(original)
          ? original.map((material) => tintHoverMaterial(material, colorHex, intensity))
          : tintHoverMaterial(original, colorHex, intensity);
        entries.push({ mesh: obj, original, tinted });
        obj.material = tinted;
      });
      current = target;
    }
    return true;
  };

  return { apply, clear: () => apply(null), activeTarget: () => current };
}
