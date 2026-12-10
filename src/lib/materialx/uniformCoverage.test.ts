// The anti-lie test for the generated path. Stub sources keep the builder's
// own tests honest about the bridges, but they cannot notice the real template
// drifting: a source that declares a uniform nobody answers still compiles here
// and only fails in a browser, as a black material. This test runs the vendored
// generator over the committed fixture and holds the real declaration list
// against what reaches the material.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { generateEssl, loadMtlxGenShader } from "./genShader";
import { buildMtlxShaderMaterial, PLACEHOLDER } from "./shaderMaterial";

const GEN_URL = new URL("../../../static/materialx/JsMaterialXGenShader.js", import.meta.url).href;
const DOCUMENT = readFileSync(fileURLToPath(new URL("./fixtures/King_mat.mtlx", import.meta.url)), "utf8");
const BASE_DIR = "/assets/king/";

// `uniform <type> <name>;` and `uniform <type> <name>[N];` — the two shapes the
// generator emits in the vertex and pixel stages.
const DECLARATION = /^uniform\s+\w+\s+(\w+)(?:\[\w+\])?;$/gm;
const SAMPLER_DECLARATION = /^uniform sampler2D (\w+);$/gm;

function declaredUniforms(source: string): string[] {
  return [...source.matchAll(DECLARATION)].map((match) => match[1] ?? "");
}

function declaredSamplers(source: string): string[] {
  return [...source.matchAll(SAMPLER_DECLARATION)].map((match) => match[1] ?? "");
}

describe("generated uniform coverage", () => {
  it("answers_every_uniform_the_real_generated_source_declares", async () => {
    const gen = await loadMtlxGenShader(GEN_URL);
    const shader = await generateEssl(gen, DOCUMENT, "M_King_B", { baseDir: BASE_DIR });

    // A silent stub or an empty generation would make every assertion below
    // vacuous: pin that this is the real template first.
    expect(shader.fragment.length).toBeGreaterThan(50_000);
    expect(shader.vertex.length).toBeGreaterThan(500);

    const material = buildMtlxShaderMaterial(shader, shader.uniforms, async () => new THREE.Texture());
    const supplied = new Set(Object.keys(material.uniforms));

    // Every declared uniform is answered today, so this list is empty. A
    // uniform the shader itself or three.js provides without an app value goes
    // here with the reason, never silently into `supplied`.
    const ALLOWLIST = new Set<string>([]);

    const declared = [...new Set([...declaredUniforms(shader.vertex), ...declaredUniforms(shader.fragment)])];
    // The declaration list itself has to be real, or `missing` is empty because
    // the scan found nothing.
    expect(declared.length).toBeGreaterThan(100);
    expect(declared).toContain("mtlximage1_file");
    expect(declared).toContain("u_lightData");

    const missing = declared.filter((name) => !supplied.has(name) && !ALLOWLIST.has(name));

    expect(missing).toEqual([]);
    material.dispose();
  });

  it("supplies_a_real_value_for_every_document_uniform", async () => {
    const gen = await loadMtlxGenShader(GEN_URL);
    const shader = await generateEssl(gen, DOCUMENT, "M_King_B", { baseDir: BASE_DIR });
    const material = buildMtlxShaderMaterial(shader, shader.uniforms, async () => new THREE.Texture());

    // A uniform present with an undefined value uploads nothing useful; the
    // generated defaults are the ones three would otherwise zero.
    for (const name of Object.keys(shader.uniforms)) {
      expect(material.uniforms[name]?.value, name).toBeDefined();
    }
    expect(material.uniforms.base?.value).toBe(1);
    expect(material.uniforms.mtlximage1_uv_scale?.value).toEqual([1, 1]);
    // Every sampler the document declares points at an image path.
    const samplers = Object.entries(shader.uniforms).filter(([, value]) => typeof value === "string");
    expect(samplers.length).toBe(5);
    for (const [name, path] of samplers) {
      expect(path, name).toMatch(new RegExp(`^${BASE_DIR}tex/.+\\.jpg$`));
    }
    material.dispose();
  });

  it("binds_every_sampler_the_real_source_declares_to_a_texture", async () => {
    const gen = await loadMtlxGenShader(GEN_URL);
    const shader = await generateEssl(gen, DOCUMENT, "M_King_B", { baseDir: BASE_DIR });

    const loadedPaths: string[] = [];
    const material = buildMtlxShaderMaterial(shader, shader.uniforms, async (path) => {
      loadedPaths.push(path);
      return new THREE.Texture();
    });

    // The declaration list has to be the real template's, or the checks below
    // are vacuous: seven samplers, five from the document and two from the
    // environment block.
    const samplers = declaredSamplers(shader.fragment);
    expect(samplers.length).toBe(7);
    expect(samplers).toContain("mtlximage1_file");

    // Every declared sampler reaches the material as a texture: a name the
    // builder missed would hold whatever texture unit it was left on, i.e.
    // black, and no unit test of the sources alone would see it.
    for (const name of samplers) {
      expect(material.uniforms[name]?.value, name).toBeInstanceOf(THREE.Texture);
    }

    // The document's five images are the ones loaded, and they land on the
    // samplers the source names, not on their string metadata.
    const images = Object.entries(shader.uniforms).filter(([, value]) => typeof value === "string");
    expect(loadedPaths).toHaveLength(images.length);
    // The decoded texture replaces the placeholder on a promise chain.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const bound = samplers.filter((name) => material.uniforms[name]?.value !== PLACEHOLDER);
    // The environment block holds the shared fill texture rather than the
    // placeholder, so the document's images are the ones a decode replaced.
    const expected = [...images.map(([name]) => name), "u_envIrradiance", "u_envRadiance"];
    expect(bound.sort()).toEqual(expected.sort());
    material.dispose();
  });

  it("derives_a_tangent_basis_when_the_mesh_authors_none", async () => {
    const gen = await loadMtlxGenShader(GEN_URL);
    const shader = await generateEssl(gen, DOCUMENT, "M_King_B", { baseDir: BASE_DIR });
    const material = buildMtlxShaderMaterial(shader, shader.uniforms, async () => new THREE.Texture());

    // sceneBuilder builds position/normal/uv/color only, so the tangent the
    // template reads is all zeros; a zero tangent zeroes the normal-mapped
    // shading normal and every BSDF response with it, which draws the material
    // black. The built source has to carry the fallback basis.
    expect(material.vertexShader).toContain("in vec3 tangent;");
    expect(material.vertexShader).toContain("tangentWorld = normalize(cross(helper, normalWorld));");
    expect(material.vertexShader).toContain("abs(normalWorld.y) < 0.99");
    material.dispose();
  });

  it("tone_maps_the_final_write_of_the_real_generated_fragment", async () => {
    const gen = await loadMtlxGenShader(GEN_URL);
    const shader = await generateEssl(gen, DOCUMENT, "M_King_B", { baseDir: BASE_DIR });

    // The final write is the generator's own last statement, and the material
    // variable name is the document's: the splice has to survive both.
    expect(shader.fragment).toContain("    out1 = vec4(King_B_out.color, 1.0);");

    const material = buildMtlxShaderMaterial(shader, shader.uniforms, async () => new THREE.Texture());

    expect(material.fragmentShader).toContain(
      "out1 = sRGBTransferOETF(vec4(ACESFilmicToneMapping(King_B_out.color), 1.0));",
    );
    material.dispose();
  });
});
