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
import { buildMtlxShaderMaterial } from "./shaderMaterial";

const GEN_URL = new URL("../../../static/materialx/JsMaterialXGenShader.js", import.meta.url).href;
const DOCUMENT = readFileSync(fileURLToPath(new URL("./fixtures/King_mat.mtlx", import.meta.url)), "utf8");
const BASE_DIR = "/assets/king/";

// `uniform <type> <name>;` and `uniform <type> <name>[N];` — the two shapes the
// generator emits in the vertex and pixel stages.
const DECLARATION = /^uniform\s+\w+\s+(\w+)(?:\[\w+\])?;$/gm;

function declaredUniforms(source: string): string[] {
  return [...source.matchAll(DECLARATION)].map((match) => match[1] ?? "");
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
});
