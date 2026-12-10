// The classifier is pure: three tests build the smallest material that shows
// one decision each, and the fourth reads the chess fixture so the allowed set
// stays honest against a real document.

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
  it("channels_mode_never_generates", () => {
    const noise = material(["image", "noise", "standard_surface"]);
    expect(classifyDocument(noise, "channels")).toEqual({ useGenerated: false, ignored: ["noise"] });
  });

  it("generated_mode_always_generates", () => {
    const noise = material(["image", "noise", "standard_surface"]);
    expect(classifyDocument(noise, "generated")).toEqual({ useGenerated: true, ignored: [] });
  });

  it("auto_generates_only_when_a_node_is_outside_the_channel_set", () => {
    const noise = material(["checkerboard", "noise", "noise", "standard_surface"]);
    expect(classifyDocument(noise, "auto")).toEqual({
      useGenerated: true,
      ignored: ["checkerboard", "noise"],
    });
    const mapped = material(["image", "tiledimage", "normalmap", "standard_surface"]);
    expect(classifyDocument(mapped, "auto")).toEqual({ useGenerated: false, ignored: [] });
  });

  it("a_constant_folded_channel_is_not_channel_mappable", () => {
    // document.ts collects literal inputs only: a base_color folded through a
    // multiply renders unauthored, so the channel path must not claim it.
    const folded = material(["image", "multiply", "standard_surface"]);
    expect(classifyDocument(folded, "auto")).toEqual({ useGenerated: true, ignored: ["multiply"] });
    // Fidelity "channels" is the user's choice: it still reports the node.
    expect(classifyDocument(folded, "channels")).toEqual({ useGenerated: false, ignored: ["multiply"] });
  });

  it("auto_stays_channel_mapped_for_the_chess_document", async () => {
    let core: MtlxCoreModule | undefined;
    core ??= await loadMtlxCore(CORE_URL);
    const text = readFileSync(fileURLToPath(new URL("King_mat.mtlx", FIXTURES)), "utf8");
    const materials = await readDocument(core, text, "/assets/king");

    expect(materials.length).toBe(2);
    for (const chess of materials) {
      expect(classifyDocument(chess, "auto")).toEqual({ useGenerated: false, ignored: [] });
    }
  });
});
