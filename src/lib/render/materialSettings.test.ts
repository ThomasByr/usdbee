import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { applyMaterialSettings, type MaterialSettings } from "./materialSettings";
import { viewerSettings } from "../state/viewerSettings.svelte";

function settings(overrides: Partial<MaterialSettings> = {}): MaterialSettings {
  return {
    transmissionMode: "screen-space",
    transmissionThickness: 0.5,
    normalMapStrength: 1,
    normalMapFlipGreen: false,
    clearcoatScale: 1,
    clearcoatRoughnessScale: 1,
    roughnessScale: 1,
    metalnessScale: 1,
    udimMipmaps: false,
    ...overrides,
  };
}

describe("applyMaterialSettings", () => {
  it("honors a provided settings snapshot without mutating global settings", () => {
    const material = new THREE.MeshPhysicalMaterial({
      transmission: 1,
      clearcoat: 0.5,
      clearcoatRoughness: 0.4,
      roughness: 0.6,
      metalness: 0.2,
    });
    material.normalMap = new THREE.Texture();
    material.userData.authoredTransmission = 1;
    material.userData.authoredClearcoat = 0.5;
    material.userData.authoredClearcoatRoughness = 0.4;
    material.userData.authoredRoughness = 0.6;
    material.userData.authoredMetalness = 0.2;
    const atlas = new THREE.DataArrayTexture(new Uint8Array(4), 1, 1, 1);
    atlas.generateMipmaps = false;
    atlas.minFilter = THREE.LinearFilter;
    atlas.userData.isUdimAtlas = true;
    atlas.userData.udimBaseMinFilter = THREE.LinearFilter;
    material.userData.udimAtlas = atlas;
    const globals = {
      transmissionMode: viewerSettings.transmissionMode,
      transmissionThickness: viewerSettings.transmissionThickness,
      normalMapStrength: viewerSettings.normalMapStrength,
      normalMapFlipGreen: viewerSettings.normalMapFlipGreen,
      clearcoatScale: viewerSettings.clearcoatScale,
      clearcoatRoughnessScale: viewerSettings.clearcoatRoughnessScale,
      roughnessScale: viewerSettings.roughnessScale,
      metalnessScale: viewerSettings.metalnessScale,
      udimMipmaps: viewerSettings.udimMipmaps,
    };

    try {
      const first = settings({
        transmissionMode: "opaque",
        normalMapStrength: 2,
        normalMapFlipGreen: true,
        clearcoatScale: 2,
        clearcoatRoughnessScale: 0.5,
        roughnessScale: 3,
        metalnessScale: 0,
        udimMipmaps: true,
      });
      expect(applyMaterialSettings(material, first)).toBe(true);
      expect(material.transmission).toBe(0);
      expect(material.normalScale.x).toBe(2);
      expect(material.normalScale.y).toBe(-2);
      expect(material.clearcoat).toBeCloseTo(1, 10);
      expect(material.clearcoatRoughness).toBeCloseTo(0.2, 10);
      expect(material.roughness).toBeCloseTo(1.8, 10);
      expect(material.metalness).toBe(0);
      expect(material.thickness).toBe(0.5);
      expect(atlas.generateMipmaps).toBe(true);
      expect(atlas.minFilter).toBe(THREE.LinearMipmapLinearFilter);

      const second = settings({
        normalMapStrength: 0.5,
        clearcoatScale: 1.5,
        clearcoatRoughnessScale: 2,
        roughnessScale: 0.5,
        metalnessScale: 2,
      });
      expect(applyMaterialSettings(material, second)).toBe(true);
      expect(material.transmission).toBe(1);
      expect(material.normalScale.x).toBe(0.5);
      expect(material.normalScale.y).toBe(0.5);
      expect(material.clearcoat).toBeCloseTo(0.75, 10);
      expect(material.clearcoatRoughness).toBeCloseTo(0.8, 10);
      expect(material.roughness).toBeCloseTo(0.3, 10);
      expect(material.metalness).toBeCloseTo(0.4, 10);
      expect(atlas.generateMipmaps).toBe(false);
      expect(atlas.minFilter).toBe(THREE.LinearFilter);

      expect(viewerSettings.transmissionMode).toBe(globals.transmissionMode);
      expect(viewerSettings.transmissionThickness).toBe(globals.transmissionThickness);
      expect(viewerSettings.normalMapStrength).toBe(globals.normalMapStrength);
      expect(viewerSettings.normalMapFlipGreen).toBe(globals.normalMapFlipGreen);
      expect(viewerSettings.clearcoatScale).toBe(globals.clearcoatScale);
      expect(viewerSettings.clearcoatRoughnessScale).toBe(globals.clearcoatRoughnessScale);
      expect(viewerSettings.roughnessScale).toBe(globals.roughnessScale);
      expect(viewerSettings.metalnessScale).toBe(globals.metalnessScale);
      expect(viewerSettings.udimMipmaps).toBe(globals.udimMipmaps);
    } finally {
      Object.assign(viewerSettings, globals);
    }
  });

  it("applies the snapshot thickness only to materials with authored transmission", () => {
    const glass = new THREE.MeshPhysicalMaterial({ transmission: 1 });
    glass.userData.authoredTransmission = 1;
    const opaque = new THREE.MeshPhysicalMaterial();

    expect(applyMaterialSettings(glass, settings({ transmissionThickness: 0.25 }))).toBe(true);
    expect(glass.thickness).toBe(0.25);

    expect(applyMaterialSettings(opaque, settings({ transmissionThickness: 0.25 }))).toBe(false);
    expect(opaque.thickness).toBe(0);
  });

  it("sets zero thickness on transmissive materials when the snapshot is zero", () => {
    const glass = new THREE.MeshPhysicalMaterial({ transmission: 1 });
    glass.userData.authoredTransmission = 0.5;
    glass.thickness = 0.8;

    expect(applyMaterialSettings(glass, settings({ transmissionThickness: 0 }))).toBe(true);
    expect(glass.thickness).toBe(0);
  });
});
