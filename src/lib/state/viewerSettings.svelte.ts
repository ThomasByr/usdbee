import type { LightUnits } from "#lib/render/lightUnits.js";

export const viewerSettings = $state({
  maxFps: 60, // 0 = Uncapped
  toneExposure: 0.4,
  ambientIntensity: 0.4,
  dirIntensity: 2.0,
  shadowsEnabled: true,
  renderScale: 1.0,
  shadowMapSize: 2048,
  shadowMapType: "PCF",
  anisotropy: 8,
  envMapIntensity: 1.0,
  toneMapping: "ACESFilmic",
  // F4: "auto" lights a stage from its own light prims when it has any and
  // falls back to the studio rig otherwise; "scene" never falls back (dark if
  // the stage authors no light); "studio" always keeps the rig.
  lightingSource: "auto" as "auto" | "scene" | "studio",
  sceneLightScale: 1.0,
  lightUnits: "usd" as LightUnits,
  transmissionMode: "screen-space" as "screen-space" | "opaque",
  transmissionQuality: 1.0,
  transmissionThickness: 0.5,
  normalMapStrength: 1.0,
  normalMapFlipGreen: false,
  clearcoatScale: 1.0,
  clearcoatRoughnessScale: 1.0,
  roughnessScale: 1.0,
  metalnessScale: 1.0,
  udimMipmaps: true,
  shadowBiasScale: 1.0,
  maxExrSize: 2048 as 2048 | 4096,
});

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function saveGraphicsPreferences() {
  try {
    localStorage.setItem(
      "usdbee_graphics",
      JSON.stringify({
        maxFps: viewerSettings.maxFps,
        ambientIntensity: viewerSettings.ambientIntensity,
        dirIntensity: viewerSettings.dirIntensity,
        shadowsEnabled: viewerSettings.shadowsEnabled,
        renderScale: viewerSettings.renderScale,
        shadowMapSize: viewerSettings.shadowMapSize,
        shadowMapType: viewerSettings.shadowMapType,
        anisotropy: viewerSettings.anisotropy,
        envMapIntensity: viewerSettings.envMapIntensity,
        toneExposure: viewerSettings.toneExposure,
        toneMapping: viewerSettings.toneMapping,
        lightingSource: viewerSettings.lightingSource,
        sceneLightScale: viewerSettings.sceneLightScale,
        lightUnits: viewerSettings.lightUnits,
        transmissionMode: viewerSettings.transmissionMode,
        transmissionQuality: viewerSettings.transmissionQuality,
        transmissionThickness: viewerSettings.transmissionThickness,
        normalMapStrength: viewerSettings.normalMapStrength,
        normalMapFlipGreen: viewerSettings.normalMapFlipGreen,
        clearcoatScale: viewerSettings.clearcoatScale,
        clearcoatRoughnessScale: viewerSettings.clearcoatRoughnessScale,
        roughnessScale: viewerSettings.roughnessScale,
        metalnessScale: viewerSettings.metalnessScale,
        udimMipmaps: viewerSettings.udimMipmaps,
        shadowBiasScale: viewerSettings.shadowBiasScale,
        maxExrSize: viewerSettings.maxExrSize,
      }),
    );
  } catch {
    // Storage can be unavailable or full; keep the in-memory settings.
  }
}

export function loadGraphicsPreferences() {
  const savedGraphics = readStorage("usdbee_graphics");
  if (savedGraphics) {
    try {
      const parsed = JSON.parse(savedGraphics);
      if (typeof parsed.maxFps === "number" && Number.isFinite(parsed.maxFps) && parsed.maxFps >= 0)
        viewerSettings.maxFps = parsed.maxFps;
      if (typeof parsed.ambientIntensity === "number" && Number.isFinite(parsed.ambientIntensity))
        viewerSettings.ambientIntensity = parsed.ambientIntensity;
      if (typeof parsed.dirIntensity === "number" && Number.isFinite(parsed.dirIntensity))
        viewerSettings.dirIntensity = parsed.dirIntensity;
      if (parsed.shadowsEnabled !== undefined) viewerSettings.shadowsEnabled = parsed.shadowsEnabled;
      if (parsed.renderScale !== undefined) viewerSettings.renderScale = parsed.renderScale;
      if (parsed.shadowMapSize !== undefined) viewerSettings.shadowMapSize = parsed.shadowMapSize;
      if (parsed.shadowMapType !== undefined) {
        // The old soft option was removed when three r183 deprecated it; PCF now uses the soft filter.
        viewerSettings.shadowMapType = parsed.shadowMapType === "PCFSoft" ? "PCF" : parsed.shadowMapType;
      }
      if (parsed.anisotropy !== undefined) viewerSettings.anisotropy = parsed.anisotropy;
      if (parsed.envMapIntensity !== undefined) viewerSettings.envMapIntensity = parsed.envMapIntensity;
      if (parsed.toneExposure !== undefined) viewerSettings.toneExposure = parsed.toneExposure;
      if (parsed.toneMapping !== undefined) viewerSettings.toneMapping = parsed.toneMapping;
      if (parsed.lightingSource !== undefined) viewerSettings.lightingSource = parsed.lightingSource;
      if (parsed.sceneLightScale !== undefined) viewerSettings.sceneLightScale = parsed.sceneLightScale;
      if (parsed.lightUnits !== undefined) viewerSettings.lightUnits = parsed.lightUnits;
      if (parsed.transmissionMode !== undefined) viewerSettings.transmissionMode = parsed.transmissionMode;
      if (parsed.transmissionQuality !== undefined)
        viewerSettings.transmissionQuality = parsed.transmissionQuality;
      viewerSettings.transmissionThickness = parsed.transmissionThickness ?? 0.5;
      if (parsed.normalMapStrength !== undefined) viewerSettings.normalMapStrength = parsed.normalMapStrength;
      if (parsed.normalMapFlipGreen !== undefined)
        viewerSettings.normalMapFlipGreen = parsed.normalMapFlipGreen;
      if (parsed.clearcoatScale !== undefined) viewerSettings.clearcoatScale = parsed.clearcoatScale;
      if (parsed.clearcoatRoughnessScale !== undefined)
        viewerSettings.clearcoatRoughnessScale = parsed.clearcoatRoughnessScale;
      if (parsed.roughnessScale !== undefined) viewerSettings.roughnessScale = parsed.roughnessScale;
      if (parsed.metalnessScale !== undefined) viewerSettings.metalnessScale = parsed.metalnessScale;
      if (parsed.udimMipmaps !== undefined) viewerSettings.udimMipmaps = parsed.udimMipmaps;
      if (parsed.shadowBiasScale !== undefined) viewerSettings.shadowBiasScale = parsed.shadowBiasScale;
      viewerSettings.maxExrSize = parsed.maxExrSize === 4096 ? 4096 : 2048;
    } catch (e) {
      console.warn("Failed to load graphics preferences", e);
    }
  }
}
