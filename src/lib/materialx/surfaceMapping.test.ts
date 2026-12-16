// The mapper is pure, so the hand-built materials below carry exactly the
// MaterialX inputs each rule needs. The chess document is the one real case:
// it fixes the shape of a mapped surface against a file that ships with the
// repo, and its shared image is what forces the authored-input report.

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
    authoredInputs: [],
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
    expect(mapped.ignored).toEqual([
      "subsurface",
      "subsurface_color",
      "subsurface_radius",
      "subsurface_scale",
    ]);
  });

  it("every_authored_input_is_mapped_or_ignored", async () => {
    // The four inputs the channel path draws; any other authored input must be
    // named in ignored, or the user-facing notice loses it.
    const drawn = ["base_color", "metalness", "normal", "specular_roughness"];

    for (const name of ["M_King_B", "M_King_W"]) {
      const chess = await chessMaterial(name);
      const mapped = mapToPreviewSurface(chess, "/assets/king");
      const reported = new Set([...mapped.ignored, ...drawn]);

      expect(chess.authoredInputs.filter((input) => !reported.has(input))).toEqual([]);
    }
  });

  it("float_image_gets_raw_colour_space_and_colour_image_gets_srgb", () => {
    const mapped = mapToPreviewSurface(
      material({
        images: [
          { name: "base_color", file_path: "/tex/base.jpg", color_space: "sRGB" },
          { name: "metalness", file_path: "/tex/metal.jpg", color_space: "raw" },
        ],
        authoredInputs: ["base_color", "metalness"],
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
        authoredInputs: ["base_color", "specular", "subsurface", "subsurface_color", "subsurface_scale"],
      }),
      "",
    );

    expect(mapped.surface?.diffuse_color).toEqual({ type: "color3f", data: [0.2, 0.4, 0.6] });
    expect(mapped.surface?.textures).toEqual([]);
    expect(mapped.ignored).toEqual(["specular", "subsurface", "subsurface_color", "subsurface_scale"]);
  });

  it("an_input_the_walk_cannot_resolve_is_reported", () => {
    // A constant or multiply node is a channel node, so no image and no
    // constant reaches the mapper: the name must still surface.
    const mapped = mapToPreviewSurface(material({ authoredInputs: ["base_color"] }), "");

    expect(mapped.surface).toBeNull();
    expect(mapped.ignored).toEqual(["base_color"]);
  });

  it("unrepresentable_textures_are_reported_by_input_name", () => {
    const mapped = mapToPreviewSurface(
      material({
        images: [
          { name: "coat", file_path: "/tex/coat.png", color_space: "raw" },
          { name: "occlusion", file_path: "/tex/ao.png", color_space: "raw" },
        ],
        authoredInputs: ["coat", "occlusion"],
      }),
      "",
    );

    expect(mapped.surface).toBeNull();
    expect(mapped.ignored).toEqual(["coat", "occlusion"]);
  });

  it("two_images_on_one_channel_share_a_slot", () => {
    const mapped = mapToPreviewSurface(
      material({
        images: [
          { name: "base_color", file_path: "/tex/first.png", color_space: "sRGB" },
          { name: "base_color", file_path: "/tex/second.png", color_space: "sRGB" },
        ],
        authoredInputs: ["base_color"],
      }),
      "",
    );

    expect(mapped.surface?.textures.map((texture) => texture.file_path)).toEqual(["/tex/first.png"]);
    expect(mapped.ignored).toEqual([]);
  });

  it("a_direct_normal_image_is_raw", () => {
    const mapped = mapToPreviewSurface(
      material({
        images: [{ name: "normal", file_path: "/tex/normal.jpg", color_space: "sRGB" }],
        authoredInputs: ["normal"],
      }),
      "",
    );

    expect(mapped.surface?.textures.map((texture) => [texture.input, texture.color_space])).toEqual([
      ["normal", "raw"],
    ]);
  });

  it("an_empty_texture_path_makes_no_slot", () => {
    const mapped = mapToPreviewSurface(
      material({
        images: [{ name: "base_color", file_path: "", color_space: "sRGB" }],
        authoredInputs: ["base_color"],
      }),
      "",
    );

    expect(mapped.surface).toBeNull();
    expect(mapped.ignored).toEqual(["base_color"]);
  });

  it("missing_texture_file_still_maps_the_slot", () => {
    const mapped = mapToPreviewSurface(
      material({
        images: [{ name: "specular_roughness", file_path: "tex/absent.png", color_space: "raw" }],
        authoredInputs: ["specular_roughness"],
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

  it("transmission_constants_map_and_a_transmission_image_stays_reported", () => {
    const mapped = mapToPreviewSurface(
      material({
        constants: new Map([
          ["base_color", { value: [1, 1, 1], type: "color3" }],
          ["transmission", { value: [1], type: "float" }],
          ["transmission_color", { value: [0.2995, 0.5, 0.450276], type: "color3" }],
          ["subsurface", { value: [0.5], type: "float" }],
        ]),
        authoredInputs: ["base_color", "subsurface", "transmission", "transmission_color"],
      }),
      "",
    );

    expect(mapped.surface?.transmission).toBe(1);
    expect(mapped.surface?.transmission_color).toEqual({
      type: "color3f",
      data: [0.2995, 0.5, 0.450276],
    });
    expect(mapped.ignored).toEqual(["subsurface"]);

    const imaged = mapToPreviewSurface(
      material({
        images: [{ name: "transmission", file_path: "/tex/mask.png", color_space: "raw" }],
        authoredInputs: ["transmission"],
      }),
      "",
    );
    expect(imaged.surface).toBeNull();
    expect(imaged.ignored).toEqual(["transmission"]);
  });

  it("open_pbr_transmission_weight_and_specular_ior_map", () => {
    const mapped = mapToPreviewSurface(
      material({
        surfaceType: "open_pbr_surface",
        constants: new Map([
          ["base_weight", { value: [0], type: "float" }],
          ["specular_roughness", { value: [0.01625], type: "float" }],
          ["specular_ior", { value: [1.54107], type: "float" }],
          ["transmission_weight", { value: [1], type: "float" }],
          ["transmission_color", { value: [0.942, 1, 0.9884], type: "color3" }],
        ]),
        authoredInputs: [
          "base_weight",
          "specular_ior",
          "specular_roughness",
          "transmission_color",
          "transmission_weight",
        ],
      }),
      "",
    );

    expect(mapped.surface?.transmission).toBe(1);
    expect(mapped.surface?.ior).toBe(1.54107);
    expect(mapped.surface?.roughness).toBe(0.01625);
    expect(mapped.surface?.transmission_color).toEqual({
      type: "color3f",
      data: [0.942, 1, 0.9884],
    });
    // base_weight is not the material's base_color alias; it stays reported.
    expect(mapped.ignored).toEqual(["base_weight"]);
  });

  it("standard_surface_specular_IOR_maps_to_ior", () => {
    const mapped = mapToPreviewSurface(
      material({
        constants: new Map([
          ["specular_IOR", { value: [1.54107], type: "float" }],
          ["transmission", { value: [1], type: "float" }],
        ]),
        authoredInputs: ["specular_IOR", "transmission"],
      }),
      "",
    );

    expect(mapped.surface?.ior).toBe(1.54107);
    expect(mapped.surface?.transmission).toBe(1);
    expect(mapped.ignored).toEqual([]);
  });

  it("gold_openpbr_authored_inputs_are_all_represented", async () => {
    const core: MtlxCoreModule = await loadMtlxCore(CORE_URL);
    const text = readFileSync(fileURLToPath(new URL("gold_openpbr.mtlx", FIXTURES)), "utf8");
    const [gold] = await readDocument(core, text, "/assets/gold");
    const mapped = mapToPreviewSurface(gold!, "/assets/gold");

    expect(mapped.surface?.diffuse_color).toEqual({
      type: "color3f",
      data: [0.910751, 0.793992, 0.405919],
    });
    expect(mapped.surface?.specular_color).toEqual({
      type: "color3f",
      data: [0.995348, 0.983757, 0.765725],
    });
    expect(mapped.surface?.roughness).toBe(0.01);
    expect(mapped.surface?.metallic).toBe(1);
    expect(mapped.ignored).toEqual([]);
  });

  it("standard_surface_gold_maps_specular_color_and_ignores_scalar_weights", async () => {
    const core: MtlxCoreModule = await loadMtlxCore(CORE_URL);
    const text = readFileSync(fileURLToPath(new URL("gold.mtlx", FIXTURES)), "utf8");
    const [gold] = await readDocument(core, text, "/assets/gold");
    const mapped = mapToPreviewSurface(gold!, "/assets/gold");

    expect(mapped.surface?.specular_color).toEqual({
      type: "color3f",
      data: [0.995348, 0.983757, 0.765725],
    });
    expect(mapped.ignored).toEqual(["base", "specular"]);
  });

  it("specular_color_constant_lands_on_the_payload_field", () => {
    const mapped = mapToPreviewSurface(
      material({
        constants: new Map([["specular_color", { value: [0.2, 0.3, 0.4], type: "color3" }]]),
        authoredInputs: ["specular_color"],
      }),
      "",
    );

    expect(mapped.surface?.specular_color).toEqual({ type: "color3f", data: [0.2, 0.3, 0.4] });
    expect(mapped.ignored).toEqual([]);
  });

  it("specular_color_image_lands_on_the_specular_color_slot", () => {
    const mapped = mapToPreviewSurface(
      material({
        images: [{ name: "specular_color", file_path: "/tex/spec.png", color_space: "sRGB" }],
        authoredInputs: ["specular_color"],
      }),
      "",
    );

    expect(mapped.surface?.textures.map((texture) => [texture.input, texture.color_space])).toEqual([
      ["specularColor", "sRGB"],
    ]);
    expect(mapped.ignored).toEqual([]);
  });

  it("a_material_with_no_mappable_input_has_no_surface", () => {
    const mapped = mapToPreviewSurface(
      material({
        constants: new Map([
          ["subsurface", { value: [0.5], type: "float" }],
          ["transmission_depth", { value: [0], type: "float" }],
        ]),
        authoredInputs: ["spectrum", "subsurface", "transmission_depth"],
        unresolved: ["spectrum"],
      }),
      "",
    );

    expect(mapped.surface).toBeNull();
    expect(mapped.ignored).toEqual(["spectrum", "subsurface", "transmission_depth"]);
  });
});
