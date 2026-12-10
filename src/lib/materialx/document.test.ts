// Fixtures are real documents: King_mat.mtlx is the chess set that the Rust
// side already uses, and the other three isolate one traversal case each.
// Every test passes the core URL explicitly, like core.test.ts does.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadMtlxCore, type MtlxCoreModule } from "./core";
import { readDocument } from "./document";

const CORE_URL = new URL("../../../static/materialx/JsMaterialXCore.js", import.meta.url).href;
const FIXTURES = new URL("./fixtures/", import.meta.url);

let core: Promise<MtlxCoreModule> | undefined;

function loadCore(): Promise<MtlxCoreModule> {
  core ??= loadMtlxCore(CORE_URL);
  return core;
}

function fixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(name, FIXTURES)), "utf8");
}

describe("readDocument", () => {
  it("reads both chess surfaces through their nodegraphs", async () => {
    const materials = await readDocument(await loadCore(), fixture("King_mat.mtlx"), "/assets/king");

    expect(materials.map((material) => material.name)).toEqual(["M_King_B", "M_King_W"]);

    const [black, white] = materials;
    expect(black.surfaceType).toBe("standard_surface");
    expect(black.images.map((image) => image.name)).toEqual([
      "base_color",
      "metalness",
      "specular_roughness",
      "subsurface",
    ]);
    expect(black.images[0]).toEqual({
      name: "base_color",
      file_path: "/assets/king/tex/king_black_base_color.jpg",
      color_space: "sRGB",
    });
    expect(black.images.map((image) => image.color_space)).toEqual(["sRGB", "raw", "raw", "raw"]);
    expect(black.normalMaps).toEqual([
      { name: "normal", file_path: "/assets/king/tex/king_black_normal.jpg" },
    ]);
    expect(black.constants.get("subsurface_scale")).toEqual({ value: [0.003], type: "float" });
    expect(black.nodeTypes).toEqual(["image", "normalmap", "standard_surface"]);
    expect(black.unresolved).toEqual([]);

    expect(white.images[0]).toEqual({
      name: "base_color",
      file_path: "/assets/king/tex/king_white_base_color.jpg",
      color_space: "sRGB",
    });
    expect(white.normalMaps).toEqual([
      { name: "normal", file_path: "/assets/king/tex/king_white_normal.jpg" },
    ]);
  });

  it("follows a graph output that names another nodegraph", async () => {
    const materials = await readDocument(
      await loadCore(),
      fixture("nested_nodegraphs.mtlx"),
      "/assets/scene",
    );

    expect(materials).toHaveLength(1);
    const [nested] = materials;
    expect(nested.name).toBe("M_Nested");
    expect(nested.surfaceType).toBe("open_pbr_surface");
    // The unconnected image in NG_Outer must not leak in, and no nodegraph
    // element may appear as a node type.
    expect(nested.images).toEqual([
      { name: "base_color", file_path: "/assets/scene/tex/inner.png", color_space: "sRGB" },
    ]);
    expect(nested.nodeTypes).toEqual(["image", "open_pbr_surface"]);
    expect(nested.unresolved).toEqual([]);
  });

  it("terminates on a self-referential input and records it", async () => {
    const materials = await readDocument(await loadCore(), fixture("cyclic_graph.mtlx"), "/assets");

    expect(materials).toHaveLength(1);
    const [cyclic] = materials;
    expect(cyclic.unresolved).toEqual(["base_color"]);
    expect(cyclic.images).toEqual([]);
    expect(cyclic.nodeTypes).toEqual(["mix", "standard_surface"]);
  });

  it("answers no materials for a library document", async () => {
    const materials = await readDocument(await loadCore(), fixture("library_only.mtlx"), "/assets");

    expect(materials).toEqual([]);
  });
});
