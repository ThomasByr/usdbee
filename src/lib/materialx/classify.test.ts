// The classifier is pure: each test builds the smallest material that shows
// one decision, and the last reads the chess fixture so the allowed set stays
// honest against a real document.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { classifyDocument } from "./classify";
import { loadMtlxCore, type MtlxCoreModule } from "./core";
import { readDocument, type MtlxMaterial } from "./document";

const CORE_URL = new URL("../../../static/materialx/JsMaterialXCore.js", import.meta.url).href;
const FIXTURES = new URL("./fixtures/", import.meta.url);

function material(nodeTypes: string[]): MtlxMaterial {
  return {
    name: "M_Test",
    surfaceType: "standard_surface",
    constants: new Map(),
    images: [],
    normalMaps: [],
    authoredInputs: [],
    nodeTypes,
    unresolved: [],
  };
}

describe("classifyDocument", () => {
  it("reports_node_types_outside_the_channel_set", () => {
    const noise = material(["checkerboard", "noise", "noise", "standard_surface"]);
    expect(classifyDocument(noise)).toEqual(["checkerboard", "noise"]);
    const mapped = material(["image", "tiledimage", "normalmap", "standard_surface"]);
    expect(classifyDocument(mapped)).toEqual([]);
  });

  it("a_constant_folded_channel_is_not_channel_mappable", () => {
    // document.ts collects literal inputs only: a base_color folded through a
    // multiply renders unauthored, so the channel path must not claim it.
    const folded = material(["image", "multiply", "standard_surface"]);
    expect(classifyDocument(folded)).toEqual(["multiply"]);
  });

  it("keeps_the_chess_document_channel_mapped", async () => {
    let core: MtlxCoreModule | undefined;
    core ??= await loadMtlxCore(CORE_URL);
    const text = readFileSync(fileURLToPath(new URL("King_mat.mtlx", FIXTURES)), "utf8");
    const materials = await readDocument(core, text, "/assets/king");

    expect(materials.length).toBe(2);
    for (const chess of materials) {
      expect(classifyDocument(chess)).toEqual([]);
    }
  });
});
