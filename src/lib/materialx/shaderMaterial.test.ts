// The generated ESSL is MaterialX's own template, not three's: it names its
// attributes and matrices itself, writes the texture coordinates unflipped and
// samples images raw. The material has to bridge all three. The stub sources
// below keep the shape the real generator answers (the King inventory is in
// task-12-report.md), so this file stays out of the wasm runtime.

import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { mtlxEnvUniforms, setMtlxLightRig } from "../render/lightUniforms";
import { buildMtlxShaderMaterial, PLACEHOLDER } from "./shaderMaterial";

const VERTEX = `precision highp float;

uniform mat4 u_worldMatrix;
uniform mat4 u_viewProjectionMatrix;
uniform mat4 u_worldInverseTransposeMatrix;

in vec3 i_position;
in vec2 i_texcoord_0;
in vec3 i_normal;
in vec3 i_tangent;

out vec2 texcoord_0;
out vec3 normalWorld;

void main()
{
    vec4 hPositionWorld = u_worldMatrix * vec4(i_position, 1.0);
    gl_Position = u_viewProjectionMatrix * hPositionWorld;
    texcoord_0 = i_texcoord_0;
    normalWorld = u_worldInverseTransposeMatrix[0].xyz * i_normal;
}
`;

// The final statement mirrors the generator's own: the material's surface
// struct written to `out1`, which is where the output transform goes.
const FRAGMENT = `precision highp float;

uniform sampler2D mtlximage1_file;
uniform float base;

out vec4 out1;

void main()
{
    surfaceshader shader_out = surfaceshader(vec3(0.5), vec3(0.0));
    out1 = vec4(shader_out.color, 1.0);
}
`;

const SOURCES = { vertex: VERTEX, fragment: FRAGMENT };

// Textures attach on a promise chain; one macrotask flushes it.
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const loadNothing: Parameters<typeof buildMtlxShaderMaterial>[2] = async () => new THREE.Texture();

describe("buildMtlxShaderMaterial", () => {
  it("shader_material_uses_glsl3_and_flips_uv", () => {
    const material = buildMtlxShaderMaterial(SOURCES, {}, loadNothing);

    expect(material).toBeInstanceOf(THREE.RawShaderMaterial);
    expect(material.glslVersion).toBe(THREE.GLSL3);
    expect(material.fragmentShader).toContain("uniform sampler2D mtlximage1_file;");

    // MaterialX writes `texcoord_0 = i_texcoord_0;` and puts the image origin
    // bottom-left; three uploads images top-down.
    expect(material.vertexShader).toContain("texcoord_0 = vec2(uv.x, 1.0 - uv.y);");
    expect(material.vertexShader).not.toMatch(/texcoord_0 = (?!vec2)/);

    // three.js binds geometry attributes by name, and the generated template
    // uses MaterialX's names.
    expect(material.vertexShader).toContain("in vec3 position;");
    expect(material.vertexShader).toContain("in vec2 uv;");
    expect(material.vertexShader).toContain("in vec3 normal;");
    expect(material.vertexShader).toContain("in vec3 tangent;");
    expect(material.vertexShader).not.toMatch(/\bi_(position|normal|texcoord_0|tangent)\b/);
  });

  it("filename_uniforms_load_through_the_injected_loader", async () => {
    const texture = new THREE.Texture();
    const loadTexture = vi.fn(async () => texture);

    const material = buildMtlxShaderMaterial(
      SOURCES,
      { mtlximage1_file: "/assets/king/base_color.png", base: 1 },
      loadTexture,
    );

    // A path is a texture, a number is a value: only the path is fetched.
    expect(loadTexture).toHaveBeenCalledTimes(1);
    expect(loadTexture).toHaveBeenCalledWith("/assets/king/base_color.png", expect.any(Function));
    expect(material.uniforms.base.value).toBe(1);
    // A placeholder draws until the decode lands, so the shader never samples
    // an unbound sampler.
    expect(material.uniforms.mtlximage1_file.value).toBeInstanceOf(THREE.Texture);

    await flush();

    expect(material.uniforms.mtlximage1_file.value).toBe(texture);
    // The generated code decodes sRGB itself, so three must not decode again.
    expect(texture.colorSpace).toBe(THREE.NoColorSpace);
  });

  it("keeps_the_placeholder_when_a_texture_fails", async () => {
    const loadTexture = vi.fn(async () => {
      throw new Error("missing image");
    });
    const material = buildMtlxShaderMaterial(SOURCES, { mtlximage1_file: "/nope.png" }, loadTexture);
    const placeholder = material.uniforms.mtlximage1_file.value;

    await flush();

    expect(material.uniforms.mtlximage1_file.value).toBe(placeholder);
  });

  it("binds_the_placeholder_to_a_sampler_no_value_answers", () => {
    // The declaration is the authority, not the value list: a sampler the
    // document left unanswered must not keep whatever texture unit it was
    // handed (black), so the builder binds the placeholder itself.
    const material = buildMtlxShaderMaterial(SOURCES, { base: 1 }, loadNothing);

    expect(material.uniforms.mtlximage1_file?.value).toBe(PLACEHOLDER);
    expect(material.uniforms.base?.value).toBe(1);
  });

  it("shares_the_environment_block_with_every_generated_material", () => {
    const material = buildMtlxShaderMaterial(SOURCES, {}, loadNothing);

    // One record, like the light rig: the ambient setting writes one value.
    expect(material.uniforms.u_envRadiance).toBe(mtlxEnvUniforms.u_envRadiance);
    expect(material.uniforms.u_envIrradiance).toBe(mtlxEnvUniforms.u_envIrradiance);
    expect(material.uniforms.u_envLightIntensity).toBe(mtlxEnvUniforms.u_envLightIntensity);
  });

  it("tone_maps_and_encodes_the_final_write", () => {
    const material = buildMtlxShaderMaterial(SOURCES, {}, loadNothing);
    const fragment = material.fragmentShader;

    // The renderer tone maps ACES and encodes the output colour space inside
    // each material shader; a RawShaderMaterial gets neither chunk, so linear
    // values would reach the drawing buffer untouched.
    expect(fragment).toContain(
      "out1 = sRGBTransferOETF(vec4(ACESFilmicToneMapping(shader_out.color), 1.0));",
    );
    // three's own curve, not a copy: the ACES input matrix is its fingerprint.
    expect(fragment).toContain("0.59719");
    expect(fragment.indexOf("vec3 ACESFilmicToneMapping")).toBeLessThan(fragment.indexOf("void main()"));
    // The renderer writes this uniform into every program it draws
    // (WebGLRenderer.setProgram); the declaration is what it writes into.
    expect(fragment).toContain("uniform float toneMappingExposure;");
    // Supplying it here would overwrite the renderer's value: material
    // uniforms upload after that write.
    expect(material.uniforms.toneMappingExposure).toBeUndefined();
  });

  it("shares_the_light_rig_with_every_generated_material", () => {
    setMtlxLightRig([
      {
        kind: "directional",
        color: new THREE.Color(1, 1, 1),
        intensity: 2,
        direction: new THREE.Vector3(0, -1, 0),
      },
    ]);
    const early = buildMtlxShaderMaterial(SOURCES, {}, loadNothing);
    const late = buildMtlxShaderMaterial(SOURCES, {}, loadNothing);

    expect(early.uniforms.u_numActiveLightSources.value).toBe(1);
    expect(early.uniforms.u_lightData.value[0]?.type).toBe(1);

    // One write reaches materials built before it, and all of them at once.
    setMtlxLightRig([]);
    for (const material of [early, late]) {
      expect(material.uniforms.u_numActiveLightSources.value).toBe(0);
      expect(material.uniforms.u_lightData.value).toEqual([]);
    }
  });

  it("matrices_follow_the_object_and_the_camera", () => {
    const material = buildMtlxShaderMaterial(SOURCES, {}, loadNothing);
    const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
    camera.position.set(1, 2, 3);
    camera.updateMatrixWorld(true);
    camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
    const object = new THREE.Object3D();
    object.position.set(4, 5, 6);
    object.scale.set(2, 2, 2);
    object.updateMatrixWorld(true);

    material.onBeforeRender(
      null as unknown as THREE.WebGLRenderer,
      null as unknown as THREE.Scene,
      camera,
      new THREE.BufferGeometry(),
      object,
      null as unknown as THREE.Group,
    );

    expect(material.uniforms.u_worldMatrix.value.elements).toEqual(object.matrixWorld.elements);
    expect(material.uniforms.u_worldInverseTransposeMatrix.value.elements).toEqual(
      object.matrixWorld.clone().invert().transpose().elements,
    );
    expect(material.uniforms.u_viewProjectionMatrix.value.elements).toEqual(
      new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements,
    );
    // Materials can be shared between objects, so the camera-side values are
    // re-read every draw.
    expect(material.uniforms.u_viewPosition.value.toArray()).toEqual([1, 2, 3]);
  });
});
