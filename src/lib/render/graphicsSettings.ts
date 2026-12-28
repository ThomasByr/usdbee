import * as THREE from "three";
import { viewerSettings } from "#lib/state/viewerSettings.svelte.js";
import { applyMaterialSettings, type MaterialSettings } from "#lib/render/materialSettings.js";
import { requestShadowUpdate, SHADOW_BASE_BIAS } from "#lib/three/shadowMapUpdate.js";
import type { RendererKit } from "#lib/three/RendererKit.svelte.js";

// A zero-thickness surface sits at its own shadow-map depth, so the texel size,
// not the flat bias, is what keeps a double-sided plane off itself.
export function shadowNormalBias(reach: number, mapSize: number): number {
  return ((2 * reach) / mapSize) * 1.5;
}

// Applies the bias scale to the rig and scene lights from the base values.
function applyShadowBiasScale(viewer: RendererKit, scale: number): boolean {
  let changed = false;
  const reach = viewer.sceneSize * 1.2;
  const lights: THREE.Light[] = [...(viewer.sceneLights ?? [])];
  if (viewer.dirLight) lights.push(viewer.dirLight);
  for (const light of lights) {
    const shadow = (light as THREE.DirectionalLight).shadow;
    if (!shadow) continue;
    const bias = SHADOW_BASE_BIAS * scale;
    const normalBias = shadowNormalBias(reach, shadow.mapSize.width) * scale;
    if (shadow.bias !== bias || shadow.normalBias !== normalBias) {
      shadow.bias = bias;
      shadow.normalBias = normalBias;
      changed = true;
    }
  }
  return changed;
}

export function syncGraphicsSettings(viewer: RendererKit) {
  const scale = viewerSettings.renderScale;
  const sMapSize = viewerSettings.shadowMapSize;
  const sMapType = viewerSettings.shadowMapType;
  const tMapping = viewerSettings.toneMapping;
  const aniso = viewerSettings.anisotropy;
  const shadowBiasScale = viewerSettings.shadowBiasScale;
  const wireframe = viewer.showWireframe;
  const envMapIntensity = viewerSettings.envMapIntensity;
  const materialSettings: MaterialSettings = {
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
  // Read loadedGroup so Viewport's $effect re-applies settings to rebuilt meshes.
  void viewer.loadedGroup;
  let changed = false;

  if (viewer.scene?.environment) {
    const intensity = viewer.sceneEnvBaseIntensity * envMapIntensity;
    if (viewer.scene.environmentIntensity !== intensity) {
      viewer.scene.environmentIntensity = intensity;
      changed = true;
    }
  }

  if (viewer.renderer) {
    const pixelRatio = window.devicePixelRatio * scale;
    if (
      typeof viewer.renderer.getPixelRatio === "function" &&
      viewer.renderer.getPixelRatio() !== pixelRatio
    ) {
      changed = true;
    }
    viewer.renderer.setPixelRatio(pixelRatio);
    const transmissionQuality = viewerSettings.transmissionQuality;
    const currentQuality = viewer.renderer.transmissionResolutionScale;
    if (typeof currentQuality === "number" && currentQuality !== transmissionQuality) changed = true;
    viewer.renderer.transmissionResolutionScale = transmissionQuality;

    let needsMaterialUpdate = false;

    const newToneMapping =
      tMapping === "ACESFilmic"
        ? THREE.ACESFilmicToneMapping
        : tMapping === "AgX"
          ? (THREE as any).AgXToneMapping
          : tMapping === "Reinhard"
            ? THREE.ReinhardToneMapping
            : THREE.LinearToneMapping;
    if (viewer.renderer.toneMapping !== newToneMapping && newToneMapping !== undefined) {
      viewer.renderer.toneMapping = newToneMapping;
      needsMaterialUpdate = true;
      changed = true;
    }

    const newShadowType =
      sMapType === "Basic"
        ? THREE.BasicShadowMap
        : sMapType === "VSM"
          ? THREE.VSMShadowMap
          : THREE.PCFShadowMap;
    if (viewer.renderer.shadowMap.type !== newShadowType) {
      viewer.renderer.shadowMap.type = newShadowType;
      needsMaterialUpdate = true;
      // The new type recompiles the depth materials and changes how the
      // map is sampled: draw it again in that mode.
      requestShadowUpdate();
    }

    if (viewer.scene) {
      viewer.scene.traverse((obj: any) => {
        if (obj.isMesh && obj.material) {
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          mats.forEach((m: any) => {
            let localMaterialUpdate = false;
            if (typeof wireframe === "boolean" && m.wireframe !== wireframe) {
              m.wireframe = wireframe;
              localMaterialUpdate = true;
            }
            if (applyMaterialSettings(m, materialSettings)) localMaterialUpdate = true;
            const textureKeys = [
              "map",
              "normalMap",
              "roughnessMap",
              "metalnessMap",
              "aoMap",
              "emissiveMap",
              "clearcoatMap",
              "clearcoatNormalMap",
              "transmissionMap",
            ];
            for (const key of textureKeys) {
              if (m[key] && m[key].isTexture && m[key].anisotropy !== aniso) {
                m[key].anisotropy = Math.min(viewer.renderer.capabilities.getMaxAnisotropy(), aniso);

                if (aniso > 1 && m[key].minFilter !== THREE.LinearMipmapLinearFilter) {
                  m[key].minFilter = THREE.LinearMipmapLinearFilter;
                  m[key].generateMipmaps = true;
                }

                m[key].needsUpdate = true;
                localMaterialUpdate = true;
              }
            }

            if (needsMaterialUpdate || localMaterialUpdate) {
              m.needsUpdate = true;
              changed = true;
            }
          });
        }
      });
    }
  }

  if (viewer.dirLight && viewer.dirLight.shadow.mapSize.width !== sMapSize) {
    viewer.dirLight.shadow.mapSize.width = sMapSize;
    viewer.dirLight.shadow.mapSize.height = sMapSize;
    viewer.dirLight.shadow.normalBias = shadowNormalBias(viewer.sceneSize * 1.2, sMapSize) * shadowBiasScale;
    if (viewer.dirLight.shadow.map) {
      viewer.dirLight.shadow.map.dispose();
      viewer.dirLight.shadow.map = null as any;
    }
    // A disposed map must be drawn again, or on-demand updates leave the
    // scene with no shadows at all.
    requestShadowUpdate();
  }
  if (applyShadowBiasScale(viewer, shadowBiasScale)) requestShadowUpdate();
  if (changed) requestShadowUpdate();
}
