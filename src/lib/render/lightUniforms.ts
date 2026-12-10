// The light rig the generated MaterialX shaders consume. The generated
// fragment's LightData struct is built from the light shader bound at
// generation (materialx/genShader.ts binds ND_directional_light as type 1):
//
//   struct LightData { int type; vec3 direction; vec3 color; float intensity; };
//
// so one entry per active light, in that member order, is the whole packing.
// three.js reads a struct array as one object per element
// (`u_lightData[0].type` -> value[0].type).
import * as THREE from "three";
import { DIRECTIONAL_LIGHT_TYPE_ID } from "../materialx/genShader";

export type MtlxRigLight = {
  // One type only: the generator binds one light shader. A second kind needs
  // its own bind id and struct members, not a field here.
  kind: "directional";
  color: THREE.Color;
  intensity: number;
  // The direction the light travels; the generated mx_directional_light
  // negates it into the surface-to-light direction.
  direction: THREE.Vector3;
};

export type MtlxLightEntry = {
  type: number;
  direction: THREE.Vector3;
  color: THREE.Color;
  intensity: number;
};

export interface MtlxLightUniformValues {
  u_numActiveLightSources: number;
  u_lightData: MtlxLightEntry[];
}

// A light at zero intensity contributes nothing, so it is not active: the
// shader's loop would only add zeros.
export function buildLightUniforms(rig: MtlxRigLight[], scale: number): MtlxLightUniformValues {
  const active = rig.filter((light) => light.intensity > 0);
  return {
    u_numActiveLightSources: active.length,
    u_lightData: active.map((light) => ({
      type: DIRECTIONAL_LIGHT_TYPE_ID,
      direction: light.direction.clone(),
      color: light.color.clone(),
      intensity: light.intensity * scale,
    })),
  };
}

// One record shared by every generated material: the rig is global, so a
// slider move writes one value instead of walking the scene. A material
// spreads the record into its uniforms, which shares these objects.
export const mtlxLightUniforms = {
  u_numActiveLightSources: { value: 0 } as THREE.IUniform<number>,
  u_lightData: { value: [] as MtlxLightEntry[] } as THREE.IUniform<MtlxLightEntry[]>,
};

// The generated pixel shader's indirect term reads a latlong (equirectangular)
// environment map, and this app ships none. A flat white 1x1 stands in: every
// direction then answers the same radiance, i.e. an unshadowed white dome,
// which is the fill the channel path gets from its AmbientLight.
// shortcut: one colour in every direction, so a glossy material reflects white
// instead of the channel path's studio environment; upgrade to a latlong HDR
// (or a cube-to-equirect pass over the scene environment) when reflections
// must match.
const FILL_TEXTURE = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
FILL_TEXTURE.needsUpdate = true;

export const mtlxEnvUniforms = {
  u_envRadiance: { value: FILL_TEXTURE } as THREE.IUniform<THREE.Texture>,
  u_envIrradiance: { value: FILL_TEXTURE } as THREE.IUniform<THREE.Texture>,
  // One mip and one sample: every sample of a flat texture is the same colour.
  u_envRadianceMips: { value: 1 } as THREE.IUniform<number>,
  // Zero samples short-circuits mx_environment_radiance to black, so this has
  // to stay above zero even at zero intensity.
  u_envRadianceSamples: { value: 1 } as THREE.IUniform<number>,
  u_envLightIntensity: { value: 0 } as THREE.IUniform<number>,
};

// The channel path's AmbientLight is the fill the generated path otherwise
// misses: both are one unshadowed dome of white light.
export function setMtlxAmbientFill(intensity: number): void {
  mtlxEnvUniforms.u_envLightIntensity.value = Math.max(0, intensity);
}

export function setMtlxLightRig(rig: MtlxRigLight[], scale = 1): void {
  const lights = buildLightUniforms(rig, scale);
  mtlxLightUniforms.u_numActiveLightSources.value = lights.u_numActiveLightSources;
  mtlxLightUniforms.u_lightData.value = lights.u_lightData;
}
