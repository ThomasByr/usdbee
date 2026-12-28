// @vitest-environment happy-dom
// The graphics blob is the only place a rendering setting survives a restart:
// a key that is not written here resets on every launch.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadGraphicsPreferences, saveGraphicsPreferences, viewerSettings } from "./viewerSettings.svelte";

beforeEach(() => {
  localStorage.clear();
  viewerSettings.lightingSource = "auto";
  viewerSettings.sceneLightScale = 1;
  viewerSettings.lightUnits = "usd";
  viewerSettings.transmissionMode = "screen-space";
  viewerSettings.transmissionQuality = 1;
  viewerSettings.transmissionThickness = 0.5;
  viewerSettings.normalMapStrength = 1;
  viewerSettings.normalMapFlipGreen = false;
  viewerSettings.clearcoatScale = 1;
  viewerSettings.clearcoatRoughnessScale = 1;
  viewerSettings.roughnessScale = 1;
  viewerSettings.metalnessScale = 1;
  viewerSettings.udimMipmaps = true;
  viewerSettings.shadowBiasScale = 1;
  viewerSettings.toneExposure = 0.4;
  viewerSettings.shadowMapType = "PCF";
  viewerSettings.maxExrSize = 2048;
  viewerSettings.maxFps = 60;
  viewerSettings.ambientIntensity = 0.4;
  viewerSettings.dirIntensity = 2.0;
});

describe("graphics preferences", () => {
  it("round-trips the lighting source and the scene light scale", () => {
    viewerSettings.lightingSource = "scene";
    viewerSettings.sceneLightScale = 2.5;
    saveGraphicsPreferences();

    viewerSettings.lightingSource = "auto";
    viewerSettings.sceneLightScale = 1;
    loadGraphicsPreferences();

    expect(viewerSettings.lightingSource).toBe("scene");
    expect(viewerSettings.sceneLightScale).toBe(2.5);
  });

  it("round-trips the light units", () => {
    viewerSettings.lightUnits = "raw";
    saveGraphicsPreferences();

    viewerSettings.lightUnits = "usd";
    loadGraphicsPreferences();

    expect(viewerSettings.lightUnits).toBe("raw");
  });

  it("round-trips the transmission and normal-map settings", () => {
    viewerSettings.transmissionMode = "opaque";
    viewerSettings.transmissionQuality = 0.5;
    viewerSettings.normalMapStrength = 1.5;
    saveGraphicsPreferences();

    viewerSettings.transmissionMode = "screen-space";
    viewerSettings.transmissionQuality = 1;
    viewerSettings.normalMapStrength = 1;
    loadGraphicsPreferences();

    expect(viewerSettings.transmissionMode).toBe("opaque");
    expect(viewerSettings.transmissionQuality).toBe(0.5);
    expect(viewerSettings.normalMapStrength).toBe(1.5);
  });

  it("round-trips the transmission thickness", () => {
    viewerSettings.transmissionThickness = 0.25;
    saveGraphicsPreferences();

    viewerSettings.transmissionThickness = 0.5;
    loadGraphicsPreferences();

    expect(viewerSettings.transmissionThickness).toBe(0.25);
  });

  it("round-trips the material, UDIM and shadow-bias settings", () => {
    viewerSettings.normalMapFlipGreen = true;
    viewerSettings.clearcoatScale = 1.5;
    viewerSettings.clearcoatRoughnessScale = 0.5;
    viewerSettings.roughnessScale = 0.8;
    viewerSettings.metalnessScale = 0.2;
    viewerSettings.udimMipmaps = true;
    viewerSettings.shadowBiasScale = 2.5;
    saveGraphicsPreferences();

    viewerSettings.normalMapFlipGreen = false;
    viewerSettings.clearcoatScale = 1;
    viewerSettings.clearcoatRoughnessScale = 1;
    viewerSettings.roughnessScale = 1;
    viewerSettings.metalnessScale = 1;
    viewerSettings.udimMipmaps = false;
    viewerSettings.shadowBiasScale = 1;
    loadGraphicsPreferences();

    expect(viewerSettings.normalMapFlipGreen).toBe(true);
    expect(viewerSettings.clearcoatScale).toBe(1.5);
    expect(viewerSettings.clearcoatRoughnessScale).toBe(0.5);
    expect(viewerSettings.roughnessScale).toBe(0.8);
    expect(viewerSettings.metalnessScale).toBe(0.2);
    expect(viewerSettings.udimMipmaps).toBe(true);
    expect(viewerSettings.shadowBiasScale).toBe(2.5);
  });

  it("round-trips the tone mapping exposure", () => {
    viewerSettings.toneExposure = 1.5;
    saveGraphicsPreferences();

    viewerSettings.toneExposure = 0.4;
    loadGraphicsPreferences();

    expect(viewerSettings.toneExposure).toBe(1.5);
  });

  it("defaults the max EXR size to 2048", () => {
    expect(viewerSettings.maxExrSize).toBe(2048);
  });

  it("round-trips the max EXR size", () => {
    viewerSettings.maxExrSize = 4096;
    saveGraphicsPreferences();

    viewerSettings.maxExrSize = 2048;
    loadGraphicsPreferences();

    expect(viewerSettings.maxExrSize).toBe(4096);
  });

  it("migrates a stored legacy PCFSoft shadow type to PCF", () => {
    localStorage.setItem("usdbee_graphics", JSON.stringify({ shadowMapType: "PCFSoft" }));

    loadGraphicsPreferences();

    expect(viewerSettings.shadowMapType).toBe("PCF");
  });

  it("round-trips the shadow map type", () => {
    viewerSettings.shadowMapType = "VSM";
    saveGraphicsPreferences();

    viewerSettings.shadowMapType = "PCF";
    loadGraphicsPreferences();

    expect(viewerSettings.shadowMapType).toBe("VSM");
  });

  it("rejects an invalid stored max EXR size", () => {
    localStorage.setItem("usdbee_graphics", JSON.stringify({ maxExrSize: 1024 }));

    loadGraphicsPreferences();

    expect(viewerSettings.maxExrSize).toBe(2048);
  });

  it("round-trips max FPS, ambient intensity and directional intensity", () => {
    viewerSettings.maxFps = 30;
    viewerSettings.ambientIntensity = 1.2;
    viewerSettings.dirIntensity = 3.5;
    saveGraphicsPreferences();

    viewerSettings.maxFps = 60;
    viewerSettings.ambientIntensity = 0.4;
    viewerSettings.dirIntensity = 2.0;
    loadGraphicsPreferences();

    expect(viewerSettings.maxFps).toBe(30);
    expect(viewerSettings.ambientIntensity).toBe(1.2);
    expect(viewerSettings.dirIntensity).toBe(3.5);
  });

  it("rejects an invalid stored max FPS", () => {
    viewerSettings.maxFps = 60;
    localStorage.setItem("usdbee_graphics", JSON.stringify({ maxFps: -10 }));

    loadGraphicsPreferences();

    expect(viewerSettings.maxFps).toBe(60);
  });

  it("keeps the defaults when an older blob carries no lighting keys", () => {
    localStorage.setItem("usdbee_graphics", JSON.stringify({ shadowsEnabled: false }));

    loadGraphicsPreferences();

    expect(viewerSettings.lightingSource).toBe("auto");
    expect(viewerSettings.sceneLightScale).toBe(1);
    expect(viewerSettings.lightUnits).toBe("usd");
    expect(viewerSettings.transmissionMode).toBe("screen-space");
    expect(viewerSettings.transmissionQuality).toBe(1);
    expect(viewerSettings.transmissionThickness).toBe(0.5);
    expect(viewerSettings.normalMapStrength).toBe(1);
    expect(viewerSettings.normalMapFlipGreen).toBe(false);
    expect(viewerSettings.clearcoatScale).toBe(1);
    expect(viewerSettings.clearcoatRoughnessScale).toBe(1);
    expect(viewerSettings.roughnessScale).toBe(1);
    expect(viewerSettings.metalnessScale).toBe(1);
    expect(viewerSettings.udimMipmaps).toBe(true);
    expect(viewerSettings.shadowBiasScale).toBe(1);
    expect(viewerSettings.toneExposure).toBe(0.4);
    viewerSettings.shadowsEnabled = true;
  });
});

describe("graphics storage failures", () => {
  it("keeps the current settings when storage reads throw", () => {
    viewerSettings.lightingSource = "scene";
    const spy = vi.spyOn(localStorage, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    try {
      expect(() => loadGraphicsPreferences()).not.toThrow();
      expect(viewerSettings.lightingSource).toBe("scene");
    } finally {
      spy.mockRestore();
    }
  });

  it("does not throw when saving fails", () => {
    const spy = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    try {
      expect(() => saveGraphicsPreferences()).not.toThrow();
    } finally {
      spy.mockRestore();
    }
  });
});
