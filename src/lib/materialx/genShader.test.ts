// The generator is vendored in static/materialx/ as three files: the glue, its
// wasm and the .data archive that holds the standard libraries. The app serves
// that folder at /materialx/; the test hands the loader a file URL of the same
// files so vitest's node environment exercises the real pair.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generateEssl, loadMtlxGenShader } from "./genShader";

const GEN_URL = new URL("../../../static/materialx/JsMaterialXGenShader.js", import.meta.url).href;
const FIXTURE = new URL("./fixtures/King_mat.mtlx", import.meta.url);
const document = readFileSync(fileURLToPath(FIXTURE), "utf8");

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

  it("answers an error for an unknown material", async () => {
    const gen = await loadMtlxGenShader(GEN_URL);

    await expect(generateEssl(gen, document, "M_Nope")).rejects.toThrow(/M_Nope/);
  });

  it("answers an error when the generator returns empty sources", async () => {
    const gen = await loadMtlxGenShader(GEN_URL);
    const emptyShader = { getSourceCode: () => "", delete: () => {} };
    const genWithEmptyOutput = { ...gen, generator: { generate: () => emptyShader } };

    await expect(generateEssl(genWithEmptyOutput, document, "M_King_B")).rejects.toThrow(/empty/);
  });
});

describe("loadMtlxGenShader", () => {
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
