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

export function setMtlxLightRig(rig: MtlxRigLight[], scale = 1): void {
  const lights = buildLightUniforms(rig, scale);
  mtlxLightUniforms.u_numActiveLightSources.value = lights.u_numActiveLightSources;
  mtlxLightUniforms.u_lightData.value = lights.u_lightData;
}
