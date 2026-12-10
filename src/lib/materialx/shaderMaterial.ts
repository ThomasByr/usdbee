// Draws one MaterialX document material with the ESSL materialx/genShader.ts
// produces. The reference viewer's shape: three.js writes the #version
// directive itself (glslVersion GLSL3), so both sources arrive without it, and
// none of three's shader chunks are available — the generated code declares its
// own attributes, matrices and image samplers, and this builder supplies them.

import * as THREE from "three";
import type { MaterialTextureLoader } from "../render/materialConverter";
import { mtlxEnvUniforms, mtlxLightUniforms } from "../render/lightUniforms";

export interface MtlxShaderSources {
  vertex: string;
  fragment: string;
}

// A value the generated ESSL declares: a scalar, a vector or matrix as an
// array, or a texture FILE PATH, which is loaded through the injected loader.
export type MtlxUniformValue = number | readonly number[] | string;

export type MtlxShaderUniforms = Record<string, MtlxUniformValue>;

// The generated vertex template names the mesh attributes itself.
const ATTRIBUTE_BINDINGS: Record<string, string> = {
  i_position: "position",
  i_normal: "normal",
  i_texcoord_0: "uv",
  i_tangent: "tangent",
};

// MaterialX's vertex template writes `texcoord_0 = i_texcoord_0;` once per UV
// set. The image origin is bottom-left there and top-down in a loaded image, so
// the flip belongs where the value enters the shader.
const TEXCOORD_ENTRY = /^(\s*)(\w+) = (i_texcoord_\d+);$/gm;

// The template normalizes the tangent it reads from the geometry. No mesh this
// app builds authors one (sceneBuilder sets position/normal/uv/color), so the
// attribute is all zeros: the tangent frame collapses, and the normal-mapped
// shading normal (normalize(T*x + B*y + N*z)) comes out as NaN, which zeroes
// every BSDF response and draws the material black. A squared length below this
// is that absent attribute.
const TANGENT_ENTRY =
  /^(\s*)tangentWorld = normalize\(mx_matrix_mul\((\w+), vec4\(i_tangent, 0\.0\)\)\.xyz\);$/gm;
const TANGENT_EPSILON_SQUARED = 1e-12;
// A normal this close to the helper axis would make the cross product unstable.
const TANGENT_HELPER_LIMIT = 0.99;
const SAMPLER_DECLARATION = /^uniform sampler2D (\w+);$/gm;

// Drawn until a texture decodes, and instead of one that fails: a sampler the
// shader declares is never left unbound. Shared by every generated material, so
// disposal must skip it.
export const PLACEHOLDER = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
PLACEHOLDER.needsUpdate = true;

// three's own output transform, spliced into the generated source: the renderer
// tone maps ACES and converts the output colour space inside each material
// shader, and a RawShaderMaterial receives neither chunk. Without them linear
// values reach the drawing buffer untouched, so the same albedo draws far
// darker than the channel path draws it. Both chunks are self-contained
// global-scope GLSL that declares the exposure uniform the renderer writes into
// every program it draws (WebGLRenderer.setProgram); a competing value in
// material.uniforms would upload over it.
const TONE_MAPPING = THREE.ShaderChunk.tonemapping_pars_fragment;
const COLOR_SPACE = THREE.ShaderChunk.colorspace_pars_fragment;

// The generator's last pixel-stage statement, the same shape for every
// document: `out1 = vec4(<material struct>.color, 1.0);`. Only the struct name
// follows the document.
const MAIN_ENTRY = /^void main\(\)$/m;
const FINAL_WRITE = /^(\s*)out1 = vec4\((.+), ([\d.]+)\);$/m;

export function buildMtlxShaderMaterial(
  sources: MtlxShaderSources,
  uniforms: MtlxShaderUniforms,
  loadTexture: MaterialTextureLoader,
): THREE.RawShaderMaterial {
  const uniformValues: Record<string, THREE.IUniform> = {
    ...supportUniforms(),
    ...mtlxLightUniforms,
    ...mtlxEnvUniforms,
    ...valueUniforms(uniforms, loadTexture),
  };
  // A sampler the source declares and no value answers is left on whatever
  // texture unit it was handed, i.e. black. The placeholder keeps it white.
  for (const name of declaredSamplers(sources.fragment)) {
    if (!uniformValues[name]) uniformValues[name] = { value: PLACEHOLDER };
  }
  const material = new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: bindAttributes(deriveTangent(flipTexcoords(sources.vertex))),
    fragmentShader: toneMap(sources.fragment),
    uniforms: uniformValues,
  });
  // The generated template names its matrices itself, so three's automatic
  // camera uniforms never reach it: this is the one place they are written.
  material.onBeforeRender = (_renderer, _scene, camera, _geometry, object) => {
    const values = material.uniforms;
    values.u_worldMatrix.value.copy(object.matrixWorld);
    values.u_worldInverseTransposeMatrix.value.copy(object.matrixWorld).invert().transpose();
    values.u_viewProjectionMatrix.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    camera.getWorldPosition(values.u_viewPosition.value);
  };
  return material;
}

// The uniforms the generated ESSL declares but no document answers: the world
// and camera matrices (every generated vertex shader declares them) and the
// private support block of its pixel shader.
function supportUniforms(): Record<string, THREE.IUniform> {
  return {
    u_worldMatrix: { value: new THREE.Matrix4() },
    u_worldInverseTransposeMatrix: { value: new THREE.Matrix4() },
    u_viewProjectionMatrix: { value: new THREE.Matrix4() },
    u_viewPosition: { value: new THREE.Vector3() },
    // A closed surface refracted from behind: the reference viewer's own
    // default, and what the channel path draws.
    u_refractionTwoSided: { value: 0 },
    // Unrotated: the stand-in fill (render/lightUniforms.ts) is uniform.
    u_envMatrix: { value: new THREE.Matrix4() },
  };
}

// The renderer's output transform, at the one statement the generated pixel
// stage writes its result to.
function toneMap(fragment: string): string {
  return (
    fragment
      // Global scope, before the first use: the curve functions and the exposure
      // uniform they read.
      .replace(MAIN_ENTRY, () => `${TONE_MAPPING}${COLOR_SPACE}\nvoid main()`)
      // Tone map first, then encode, as the renderer's own shaders do.
      .replace(
        FINAL_WRITE,
        (_match, indent: string, color: string, alpha: string) =>
          `${indent}out1 = sRGBTransferOETF(vec4(ACESFilmicToneMapping(${color}), ${alpha}));`,
      )
  );
}

function flipTexcoords(vertex: string): string {
  return vertex.replace(TEXCOORD_ENTRY, "$1$2 = vec2($3.x, 1.0 - $3.y);");
}

// An absent tangent attribute is replaced by a basis taken from the shaded
// normal. shortcut: that basis is arbitrary around the normal, so a normal map's
// tangent axis follows the normal's, not the authored UV flow; upgrade when the
// geometry carries tangents (USD primvars:tangents) and the builder can tell.
function deriveTangent(vertex: string): string {
  return vertex.replace(
    TANGENT_ENTRY,
    `$1tangentWorld = mx_matrix_mul($2, vec4(i_tangent, 0.0)).xyz;
` +
      `$1if (dot(tangentWorld, tangentWorld) > ${TANGENT_EPSILON_SQUARED})
` +
      `$1{
` +
      `$1    tangentWorld = normalize(tangentWorld);
` +
      `$1}
` +
      `$1else
` +
      `$1{
` +
      `$1    vec3 helper = abs(normalWorld.y) < ${TANGENT_HELPER_LIMIT} ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
` +
      `$1    tangentWorld = normalize(cross(helper, normalWorld));
` +
      `$1}`,
  );
}

function declaredSamplers(fragment: string): string[] {
  return [...fragment.matchAll(SAMPLER_DECLARATION)].map((match) => match[1] ?? "");
}

function bindAttributes(vertex: string): string {
  let source = vertex;
  for (const [generated, bound] of Object.entries(ATTRIBUTE_BINDINGS)) {
    source = source.replace(new RegExp(`\\b${generated}\\b`, "g"), bound);
  }
  return source;
}

function valueUniforms(
  uniforms: MtlxShaderUniforms,
  loadTexture: MaterialTextureLoader,
): Record<string, THREE.IUniform> {
  const values: Record<string, THREE.IUniform> = {};
  for (const [name, value] of Object.entries(uniforms)) {
    if (typeof value !== "string") {
      values[name] = { value };
      continue;
    }
    const uniform: THREE.IUniform = { value: PLACEHOLDER };
    values[name] = uniform;
    loadTexture(value, () => {})
      .then((texture) => {
        // The generated code decodes sRGB itself (NG_srgb_texture_to_lin_rec709),
        // so three must not decode the upload as well.
        texture.colorSpace = THREE.NoColorSpace;
        uniform.value = texture;
      })
      // Fail-soft per texture, as on the channel path: the placeholder stays.
      .catch(() => {});
  }
  return values;
}
