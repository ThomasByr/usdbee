// The generator is vendored in static/materialx/ as three files: the glue, its
// wasm and the .data archive that holds the standard libraries. The app serves
// that folder at /materialx/; the test hands the loader a file URL of the same
// files so vitest's node environment exercises the real pair.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generateEssl, loadMtlxGenShader, MtlxUniformError, type MtlxShader } from "./genShader";

const GEN_URL = new URL("../../../static/materialx/JsMaterialXGenShader.js", import.meta.url).href;
const FIXTURE = new URL("./fixtures/King_mat.mtlx", import.meta.url);
const document = readFileSync(fileURLToPath(FIXTURE), "utf8");

// Escalates (a multiply the channels do not fold) and declares a sampler with
// no image behind it: the one case the uniform gate has to refuse.
const NO_IMAGE = `<materialx version="1.39">
  <nodegraph name="NG_Gate">
    <image name="mtlximage1" type="color3">
      <input name="file" type="filename" value="" />
    </image>
    <multiply name="m" type="color3">
      <input name="in1" type="color3" nodename="mtlximage1" />
      <input name="in2" type="color3" value="0.5, 0.5, 0.5" />
    </multiply>
    <output name="base_color_output" type="color3" nodename="m" />
  </nodegraph>
  <standard_surface name="SR_Gate" type="surfaceshader">
    <input name="base_color" type="color3" nodegraph="NG_Gate" output="base_color_output" />
  </standard_surface>
  <surfacematerial name="M_Gate" type="material">
    <input name="surfaceshader" type="surfaceshader" nodename="SR_Gate" />
  </surfacematerial>
</materialx>`;

// The second call measured ~85 ms in node. 500 ms leaves room for a cold CI
// machine while staying well under a reload of the module (~200 ms) plus the
// 138 ms library load.
const SECOND_CALL_BUDGET_MS = 500;

describe("generateEssl", () => {
  it("generates a fragment shader for the chess material", async () => {
    const gen = await loadMtlxGenShader(GEN_URL);

    const shader = await generateEssl(gen, document, "M_King_B");

    expect(shader.fragment.length).toBeGreaterThan(1000);
    expect(shader.fragment).toContain("precision");
    expect(shader.fragment.startsWith("#version")).toBe(false);
    expect(shader.vertex.length).toBeGreaterThan(0);
    expect(shader.vertex.startsWith("#version")).toBe(false);

    // Both names come from this document, not from the standard libraries: the
    // shader variable is named after its surfaceshader (<standard_surface
    // name="King_B">) and the uniform after its nodegraph's first image node.
    expect(shader.fragment).toContain("King_B_out");
    expect(shader.fragment).toContain("mtlximage1_file");
  });

  it("is repeatable and stays offline after the first generation", async () => {
    const gen = await loadMtlxGenShader(GEN_URL);
    const first = await generateEssl(gen, document, "M_King_B");

    const start = performance.now();
    const second = await generateEssl(gen, document, "M_King_B", { lightCount: 1 });
    const elapsed = performance.now() - start;

    expect(second).toEqual(first);
    expect(elapsed).toBeLessThan(SECOND_CALL_BUDGET_MS);
  });

  it("answers a value for every uniform the pixel stage publishes", async () => {
    const gen = await loadMtlxGenShader(GEN_URL);

    const { uniforms } = await generateEssl(gen, document, "M_King_B", { baseDir: "/assets/king/" });

    // The generator's own defaults, not three's zero fill: an unset uv_scale is
    // (0, 0) in GL, and that collapses every image to one texel.
    expect(uniforms.mtlximage1_uv_scale).toEqual([1, 1]);
    expect(uniforms.mtlximage1_uv_offset).toEqual([0, 0]);
    // Declared on the inherited nodedef, never spelled by this document.
    expect(uniforms.base).toBe(1);
    expect(uniforms.specular_IOR).toBe(1.5);
    expect(uniforms.emission_color).toEqual([1, 1, 1]);
    expect(uniforms.thin_walled).toBe(0);
    // The image uniform names its node, not the input it feeds, and the path is
    // joined against the document's folder like the channel path's.
    expect(uniforms.mtlximage1_file).toBe("/assets/king/tex/king_black_base_color.jpg");
  });

  it("binds_a_directional_light_shader_so_the_struct_can_be_filled", async () => {
    const gen = await loadMtlxGenShader(GEN_URL);

    const { fragment } = await generateEssl(gen, document, "M_King_B");

    // Unbound, the struct is `{ int type; }` and sampleLightSource writes
    // zeros; render/lightUniforms.ts packs against these members.
    const struct = fragment.slice(
      fragment.indexOf("struct LightData"),
      fragment.indexOf("uniform LightData"),
    );
    expect(struct).toContain("vec3 direction;");
    expect(struct).toContain("vec3 color;");
    expect(struct).toContain("float intensity;");
    expect(fragment).toContain("light.type == 1");
  });

  it("refuses_a_document_whose_sampler_has_no_image", async () => {
    const gen = await loadMtlxGenShader(GEN_URL);

    // The resolver turns this into the channel approximation plus a notice,
    // instead of drawing a material that samples nothing.
    await expect(generateEssl(gen, NO_IMAGE, "M_Gate")).rejects.toThrow(MtlxUniformError);
    await expect(generateEssl(gen, NO_IMAGE, "M_Gate")).rejects.toThrow(/mtlximage1_file/);
  });

  it("answers an error for an unknown material", async () => {
    const gen = await loadMtlxGenShader(GEN_URL);

    await expect(generateEssl(gen, document, "M_Nope")).rejects.toThrow(/M_Nope/);
  });

  it("answers an error when the generator returns empty sources", async () => {
    const gen = await loadMtlxGenShader(GEN_URL);
    const emptyShader = { getSourceCode: () => "", delete: () => {} } as unknown as MtlxShader;
    const genWithEmptyOutput = { ...gen, generator: { generate: () => emptyShader } };

    await expect(generateEssl(genWithEmptyOutput, document, "M_King_B")).rejects.toThrow(/empty/);
  });
});

describe("loadMtlxGenShader", () => {
  it("reports_a_generator_asset_it_cannot_read", async () => {
    // Not a file URL: the loader reads the wasm and the data itself, so a
    // missing pair is this rejection. The glue's own abort rejects a promise it
    // never returns, which surfaces as an unhandled rejection no caller can
    // catch.
    await expect(loadMtlxGenShader("/materialx/JsMaterialXGenShader.js")).rejects.toThrow(
      /No MaterialX generator asset at \/materialx\/JsMaterialXGenShader\.wasm/,
    );
  });

  it("does not cache a failed load", async () => {
    const missing = new URL("../../../static/materialx/NoSuchGenShader.js", import.meta.url).href;

    const first = loadMtlxGenShader(missing);
    await expect(first).rejects.toThrow();

    // A poisoned cache would hand back the settled rejection instead.
    const second = loadMtlxGenShader(missing);
    expect(second).not.toBe(first);
    await expect(second).rejects.toThrow();
  });

  it("is memoized", async () => {
    const first = loadMtlxGenShader(GEN_URL);
    const second = loadMtlxGenShader(GEN_URL);

    expect(await first).toBe(await second);
  });
});
