// The mapper is pure, so the hand-built materials below carry exactly the
// MaterialX inputs each rule needs. The chess document is the one real case:
// it fixes the shape of a mapped surface against a file that ships with the
// repo.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadMtlxCore, type MtlxCoreModule } from "./core";
import { readDocument, type MtlxMaterial } from "./document";
import { mapToPreviewSurface } from "./surfaceMapping";

const CORE_URL = new URL("../../../static/materialx/JsMaterialXCore.js", import.meta.url).href;
const FIXTURES = new URL("./fixtures/", import.meta.url);

function material(overrides: Partial<MtlxMaterial> = {}): MtlxMaterial {
  return {
    name: "M_Test",
    surfaceType: "standard_surface",
    constants: new Map(),
    images: [],
    normalMaps: [],
    nodeTypes: ["standard_surface"],
    unresolved: [],
    ...overrides,
  };
}

async function chessMaterial(name: string): Promise<MtlxMaterial> {
  const core: MtlxCoreModule = await loadMtlxCore(CORE_URL);
  const text = readFileSync(fileURLToPath(new URL("King_mat.mtlx", FIXTURES)), "utf8");
  const materials = await readDocument(core, text, "/assets/king");
  const found = materials.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`fixture has no ${name}`);
  return found;
}

describe("mapToPreviewSurface", () => {
  it("chess_surface_maps_four_textures", async () => {
    const mapped = mapToPreviewSurface(await chessMaterial("M_King_B"), "/assets/king");

    expect(mapped.surface?.textures.map((texture) => texture.input)).toEqual([
      "diffuseColor",
      "metallic",
      "roughness",
      "normal",
    ]);
    expect(mapped.surface?.textures.map((texture) => texture.file_path)).toEqual([
      "/assets/king/tex/king_black_base_color.jpg",
      "/assets/king/tex/king_shared_metallic.jpg",
      "/assets/king/tex/king_black_roughness.jpg",
      "/assets/king/tex/king_black_normal.jpg",
    ]);
    expect(mapped.surface?.normal).toBeNull();
    expect(mapped.ignored).toEqual(["subsurface", "subsurface_scale"]);
  });

  it("float_image_gets_raw_colour_space_and_colour_image_gets_srgb", () => {
    const mapped = mapToPreviewSurface(
      material({
        images: [
          { name: "base_color", file_path: "/tex/base.jpg", color_space: "sRGB" },
          { name: "metalness", file_path: "/tex/metal.jpg", color_space: "raw" },
        ],
      }),
      "",
    );

    expect(mapped.surface?.textures.map((texture) => [texture.input, texture.color_space])).toEqual([
      ["diffuseColor", "sRGB"],
      ["metallic", "raw"],
    ]);
    expect(mapped.surface?.textures[0]).toEqual({
      input: "diffuseColor",
      file_path: "/tex/base.jpg",
      st_primvar: "st",
      wrap_s: null,
      wrap_t: null,
      uv_transform: null,
      value_scale: null,
      value_bias: null,
      color_space: "sRGB",
    });
  });

  it("subsurface_inputs_are_reported_ignored", () => {
    const mapped = mapToPreviewSurface(
      material({
        constants: new Map([
          ["base_color", { value: [0.2, 0.4, 0.6], type: "color3" }],
          ["subsurface", { value: [0.5], type: "float" }],
          ["subsurface_scale", { value: [0.003], type: "float" }],
          ["specular", { value: [1], type: "float" }],
        ]),
        images: [{ name: "subsurface_color", file_path: "/tex/scatter.jpg", color_space: "raw" }],
      }),
      "",
    );

    expect(mapped.surface?.diffuse_color).toEqual({ type: "color3f", data: [0.2, 0.4, 0.6] });
    expect(mapped.surface?.textures).toEqual([]);
    expect(mapped.ignored).toEqual(["specular", "subsurface", "subsurface_color", "subsurface_scale"]);
  });

  it("missing_texture_file_still_maps_the_slot", () => {
    const mapped = mapToPreviewSurface(
      material({
        images: [{ name: "specular_roughness", file_path: "tex/absent.png", color_space: "raw" }],
      }),
      "/elsewhere/king",
    );

    expect(mapped.surface?.textures).toEqual([
      {
        input: "roughness",
        file_path: "/elsewhere/king/tex/absent.png",
        st_primvar: "st",
        wrap_s: null,
        wrap_t: null,
        uv_transform: null,
        value_scale: null,
        value_bias: null,
        color_space: "raw",
      },
    ]);
    expect(mapped.ignored).toEqual([]);
  });

  it("a_material_with_no_mappable_input_has_no_surface", () => {
    const mapped = mapToPreviewSurface(
      material({
        constants: new Map([
          ["subsurface", { value: [0.5], type: "float" }],
          ["transmission_weight", { value: [1], type: "float" }],
        ]),
        unresolved: ["spectrum"],
      }),
      "",
    );

    expect(mapped.surface).toBeNull();
    expect(mapped.ignored).toEqual(["spectrum", "subsurface", "transmission_weight"]);
  });
});
