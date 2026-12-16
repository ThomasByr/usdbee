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

// Per-material settings captured once per sync so a reactive caller
// subscribes to every knob before any scene guard can return early.
export interface MaterialSettings {
  transmissionMode: "screen-space" | "opaque";
  transmissionThickness: number;
  normalMapStrength: number;
  normalMapFlipGreen: boolean;
  clearcoatScale: number;
  clearcoatRoughnessScale: number;
  roughnessScale: number;
  metalnessScale: number;
  udimMipmaps: boolean;
}

// Applies the live per-material settings to one material: normal strength and
// green flip, the recorded base scales, the UDIM atlas mipmap toggle and the
// authored transmission's Opaque clamp.
// Returns true when a material property changed (the caller marks needsUpdate).
export function applyMaterialSettings(m: any, settings: MaterialSettings = viewerSettings): boolean {
  let changed = false;
  const normalStrength = settings.normalMapStrength;
  const normalFlipGreen = settings.normalMapFlipGreen;
  if (m.normalMap && m.normalScale) {
    const normalY = normalStrength * (normalFlipGreen ? -1 : 1);
    if (m.normalScale.x !== normalStrength || m.normalScale.y !== normalY) {
      m.normalScale.set(normalStrength, normalY);
      changed = true;
    }
  }
  if (typeof m.userData?.authoredTransmission === "number") {
    const transmission = settings.transmissionMode === "opaque" ? 0 : m.userData.authoredTransmission;
    if (m.transmission !== transmission) {
      m.transmission = transmission;
      changed = true;
    }
    // shortcut: thickness is a global approximation in local units, not
    // geometry-derived; 0.5 comes from the sweep (0 thin/flat, 0.5 clear
    // lensing, 1 over-refracted); upgrade if a per-prim thickness is needed.
    if (m.userData.authoredTransmission > 0 && m.thickness !== settings.transmissionThickness) {
      m.thickness = settings.transmissionThickness;
      changed = true;
    }
  }
  if (applyMaterialScale(m, "authoredClearcoat", "clearcoat", settings.clearcoatScale)) {
    changed = true;
  }
  if (
    applyMaterialScale(
      m,
      "authoredClearcoatRoughness",
      "clearcoatRoughness",
      settings.clearcoatRoughnessScale,
    )
  ) {
    changed = true;
  }
  if (applyMaterialScale(m, "authoredRoughness", "roughness", settings.roughnessScale)) {
    changed = true;
  }
  if (applyMaterialScale(m, "authoredMetalness", "metalness", settings.metalnessScale)) {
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
    const enableMipmaps = settings.udimMipmaps && baseFilter === THREE.LinearFilter;
    const targetFilter = enableMipmaps ? THREE.LinearMipmapLinearFilter : baseFilter;
    if (udimAtlas.generateMipmaps !== enableMipmaps || udimAtlas.minFilter !== targetFilter) {
      udimAtlas.generateMipmaps = enableMipmaps;
      udimAtlas.minFilter = targetFilter;
      udimAtlas.needsUpdate = true;
    }
  }
  return changed;
}
