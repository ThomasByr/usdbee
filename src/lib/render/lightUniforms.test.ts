// The generated pixel shader's LightData struct is built from the light shader
// bound at generation. materialx/genShader.ts binds ND_directional_light as
// type id 1, which makes the struct
//   { int type; vec3 direction; vec3 color; float intensity; }
// (genShader.test.ts pins those members against the real source). three.js
// reads a struct array as one object per element, so one entry per active light
// in that member order is the whole bridge.

import { describe, expect, it } from "vitest";
import * as THREE from "three";
import {
  buildLightUniforms,
  mtlxEnvUniforms,
  mtlxLightUniforms,
  setMtlxAmbientFill,
  setMtlxLightRig,
  type MtlxRigLight,
} from "./lightUniforms";

function rigLight(intensity = 2): MtlxRigLight {
  return {
    kind: "directional",
    color: new THREE.Color(1, 1, 1),
    intensity,
    direction: new THREE.Vector3(0, -1, 0),
  };
}

describe("buildLightUniforms", () => {
  it("builds_one_entry_per_enabled_light", () => {
    const lights = buildLightUniforms([rigLight(), rigLight()], 1);

    expect(lights.u_numActiveLightSources).toBe(2);
    expect(lights.u_lightData).toHaveLength(2);
  });

  it("zero_lights_answers_zero_count", () => {
    const lights = buildLightUniforms([], 1);

    expect(lights.u_numActiveLightSources).toBe(0);
    expect(lights.u_lightData).toEqual([]);
  });

  it("packs_the_type_and_intensity_of_the_generated_struct", () => {
    const light = rigLight(2);

    const { u_lightData } = buildLightUniforms([light], 0.5);

    // One object per light, one key per struct member, in declaration order.
    expect(Object.keys(u_lightData[0]!)).toEqual(["type", "direction", "color", "intensity"]);
    // The id sampleLightSource dispatches on (`light.type == 1`).
    expect(u_lightData[0]!.type).toBe(1);
    expect(u_lightData[0]!.intensity).toBe(1);
    expect(u_lightData[0]!.direction.toArray()).toEqual([0, -1, 0]);
  });

  it("leaves_a_zero_intensity_light_out", () => {
    const lights = buildLightUniforms([rigLight(0), rigLight(1)], 1);

    // The shader's loop would only add zeros for it.
    expect(lights.u_numActiveLightSources).toBe(1);
    expect(lights.u_lightData).toHaveLength(1);
  });

  it("reaches_a_material_built_before_the_rig_changed", () => {
    // One record shared by every generated material: the rig is global, so a
    // slider move must not need a scene walk.
    setMtlxLightRig([rigLight(2)]);
    const material = { uniforms: { ...mtlxLightUniforms } };

    expect(material.uniforms.u_numActiveLightSources.value).toBe(1);
    expect(material.uniforms.u_lightData.value[0]?.intensity).toBe(2);

    setMtlxLightRig([]);
    expect(material.uniforms.u_numActiveLightSources.value).toBe(0);
    expect(material.uniforms.u_lightData.value).toEqual([]);
  });
});

describe("setMtlxAmbientFill", () => {
  it("lights_the_environment_block_from_the_ambient_intensity", () => {
    // The generated path has no AmbientLight: its indirect fill is the
    // environment block, so the channel path's ambient setting drives it.
    setMtlxAmbientFill(0.4);

    expect(mtlxEnvUniforms.u_envLightIntensity.value).toBe(0.4);
    // Zero samples short-circuits the radiance integral to black, so an
    // intensity alone would still draw nothing.
    expect(mtlxEnvUniforms.u_envRadianceSamples.value).toBeGreaterThan(0);
    expect(mtlxEnvUniforms.u_envRadiance.value).toBeInstanceOf(THREE.Texture);
    expect(mtlxEnvUniforms.u_envIrradiance.value).toBe(mtlxEnvUniforms.u_envRadiance.value);

    setMtlxAmbientFill(0);
    expect(mtlxEnvUniforms.u_envLightIntensity.value).toBe(0);
  });

  it("reaches_a_material_built_before_the_setting_changed", () => {
    const material = { uniforms: { ...mtlxEnvUniforms } };

    setMtlxAmbientFill(1.5);

    expect(material.uniforms.u_envLightIntensity.value).toBe(1.5);
  });
});
