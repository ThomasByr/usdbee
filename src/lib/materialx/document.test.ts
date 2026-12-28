// Fixtures are real documents: King_mat.mtlx is the chess set that the Rust
// side already uses, and the others isolate one traversal case each (nested
// graphs, a cycle, a library file, colour-space spellings, path spellings).
// Every test passes the core URL explicitly, like core.test.ts does.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadMtlxCore, type MtlxCoreModule } from "./core";
import { readDocument } from "./document";
import { joinPath } from "./document";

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

// One node per link, chained by nodename, ending at an image.
function deepChainDocument(links: number): string {
  const nodes = [
    `<image name="deep_image" type="color3"><input name="file" type="filename" value="tex/deep.png" /></image>`,
  ];
  for (let index = 1; index <= links; index++) {
    const producer = index === links ? "deep_image" : `next_${index + 1}`;
    nodes.push(
      `<mix name="next_${index}" type="color3"><input name="fg" type="color3" nodename="${producer}" /></mix>`,
    );
  }
  return `<materialx version="1.39">${nodes.join("")}
  <standard_surface name="SR_deep" type="surfaceshader">
    <input name="base_color" type="color3" nodename="next_1" />
  </standard_surface>
  <surfacematerial name="M_Deep" type="material">
    <input name="surfaceshader" type="surfaceshader" nodename="SR_deep" />
  </surfacematerial></materialx>`;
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
    // Three of these reach the same image element, so the image list names one.
    expect(black.authoredInputs).toEqual([
      "base_color",
      "metalness",
      "normal",
      "specular_roughness",
      "subsurface",
      "subsurface_color",
      "subsurface_radius",
      "subsurface_scale",
    ]);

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
    expect(nested.authoredInputs).toEqual(["base_color"]);
  });

  it("terminates on a self-referential input and records it", async () => {
    const materials = await readDocument(await loadCore(), fixture("cyclic_graph.mtlx"), "/assets");

    expect(materials).toHaveLength(1);
    const [cyclic] = materials;
    expect(cyclic.unresolved).toEqual(["base_color"]);
    expect(cyclic.authoredInputs).toEqual(["base_color"]);
    expect(cyclic.images).toEqual([]);
    expect(cyclic.nodeTypes).toEqual(["mix", "standard_surface"]);
  });

  it("answers no materials for a library document", async () => {
    const materials = await readDocument(await loadCore(), fixture("library_only.mtlx"), "/assets");

    expect(materials).toEqual([]);
  });

  it("honours an element-level colour space, with the file input winning", async () => {
    const materials = await readDocument(await loadCore(), fixture("colour_space_variants.mtlx"), "/assets");

    const [elementLevel, untagged, fileWins] = materials;
    expect(elementLevel.images[0]).toEqual({
      name: "base_color",
      file_path: "/assets/tex/element.png",
      color_space: "sRGB",
    });
    expect(untagged.images[0].color_space).toBe("raw");
    expect(fileWins.images[0].color_space).toBe("raw");
  });

  it("keeps a root base dir and the base spelling", async () => {
    const core = await loadCore();

    const root = await readDocument(core, fixture("King_mat.mtlx"), "/");
    expect(root[0].images[0].file_path).toBe("/tex/king_black_base_color.jpg");

    const windows = await readDocument(core, fixture("King_mat.mtlx"), "C:\\assets\\king");
    expect(windows[0].images[0].file_path).toBe("C:\\assets\\king\\tex\\king_black_base_color.jpg");

    const mixed = await readDocument(core, fixture("path_spellings.mtlx"), "/assets");
    expect(mixed[0].images[0].file_path).toBe("/assets/tex/a.png");
  });

  it("stops a chain longer than the depth budget", async () => {
    const materials = await readDocument(await loadCore(), deepChainDocument(33), "/assets");

    expect(materials).toHaveLength(1);
    expect(materials[0].unresolved).toEqual(["base_color"]);
  });
});

describe("joinPath", () => {
  it("keeps absolute POSIX, drive and UNC paths unchanged", () => {
    expect(joinPath("looks", "/shared/a.png")).toBe("/shared/a.png");
    expect(joinPath("looks", "C:\\tex\\a.png")).toBe("C:\\tex\\a.png");
    expect(joinPath("looks", "\\\\srv\\share\\a.png")).toBe("\\\\srv\\share\\a.png");
  });

  it("joins relative paths with the base separator", () => {
    expect(joinPath("looks", "tex/a.png")).toBe("looks/tex/a.png");
    expect(joinPath("C:\\looks", "tex\\a.png")).toBe("C:\\looks\\tex\\a.png");
    expect(joinPath("", "tex/a.png")).toBe("tex/a.png");
  });
});
