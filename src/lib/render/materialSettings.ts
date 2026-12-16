import * as THREE from "three";
import { viewerSettings } from "../state/viewerSettings.svelte";

// Multiplies a converted material's recorded base constant, never the last
// written value, so repeated syncs do not compound.
function applyMaterialScale(m: any, baseKey: string, prop: string, scale: number): boolean {
  const base = m.userData?.[baseKey];
  if (typeof base !== "number") return false;
  const value = base * scale;
  if (m[prop] === value) return false;
  m[prop] = value;
  return true;
}

// Applies the live per-material settings to one material: normal strength and
// green flip, the recorded base scales, the UDIM atlas mipmap toggle, env map
// intensity and the authored transmission's Opaque clamp.
// Returns true when a material property changed (the caller marks needsUpdate).
export function applyMaterialSettings(m: any): boolean {
  let changed = false;
  const normalStrength = viewerSettings.normalMapStrength;
  const normalFlipGreen = viewerSettings.normalMapFlipGreen;
  if (m.normalMap && m.normalScale) {
    const normalY = normalStrength * (normalFlipGreen ? -1 : 1);
    if (m.normalScale.x !== normalStrength || m.normalScale.y !== normalY) {
      m.normalScale.set(normalStrength, normalY);
      changed = true;
    }
  }
  const envIntensity = viewerSettings.envMapIntensity;
  if (typeof m.envMapIntensity === "number" && m.envMapIntensity !== envIntensity) {
    m.envMapIntensity = envIntensity;
    changed = true;
  }
  if (typeof m.userData?.authoredTransmission === "number") {
    const transmission = viewerSettings.transmissionMode === "opaque" ? 0 : m.userData.authoredTransmission;
    if (m.transmission !== transmission) {
      m.transmission = transmission;
      changed = true;
    }
  }
  if (applyMaterialScale(m, "authoredClearcoat", "clearcoat", viewerSettings.clearcoatScale)) {
    changed = true;
  }
  if (
    applyMaterialScale(
      m,
      "authoredClearcoatRoughness",
      "clearcoatRoughness",
      viewerSettings.clearcoatRoughnessScale,
    )
  ) {
    changed = true;
  }
  if (applyMaterialScale(m, "authoredRoughness", "roughness", viewerSettings.roughnessScale)) {
    changed = true;
  }
  if (applyMaterialScale(m, "authoredMetalness", "metalness", viewerSettings.metalnessScale)) {
    changed = true;
  }
  const udimAtlas = m.userData?.udimAtlas;
  if (
    udimAtlas?.isTexture &&
    udimAtlas.userData?.isUdimAtlas === true &&
    typeof udimAtlas.userData?.udimBaseMinFilter === "number"
  ) {
    const baseFilter = udimAtlas.userData.udimBaseMinFilter;
    // Only byte atlases (linear base filter) can take a mip chain; float
    // atlases stay at their nearest base filter.
    const enableMipmaps = viewerSettings.udimMipmaps && baseFilter === THREE.LinearFilter;
    const targetFilter = enableMipmaps ? THREE.LinearMipmapLinearFilter : baseFilter;
    if (udimAtlas.generateMipmaps !== enableMipmaps || udimAtlas.minFilter !== targetFilter) {
      udimAtlas.generateMipmaps = enableMipmaps;
      udimAtlas.minFilter = targetFilter;
      udimAtlas.needsUpdate = true;
    }
  }
  return changed;
}
