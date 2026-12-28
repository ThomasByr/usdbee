// Load-time resolution: one read + parse per document path (shared by every
// material of that file), mapped per material name onto the preview surface,
// and fail-soft when the document cannot be read. The real core parses the
// fixture text, the same way document.test.ts reads it.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { applyMtlxResolution, clearMtlxCache } from "./resolve";
import type { EmbeddedMtlx, MaterialInfo, PreviewSurface } from "../stage/types";

const CORE_URL = new URL("../../../static/materialx/JsMaterialXCore.js", import.meta.url).href;
const KING = readFileSync(fileURLToPath(new URL("./fixtures/King_mat.mtlx", import.meta.url)), "utf8");
const FILE_PATH = "/assets/king/King_mat.mtlx";

// A document whose base colour is fed by a node type the channel path cannot
// draw: the node type and the input name both have to reach `ignored`.
const NOISE = `<materialx version="1.39">
  <noise name="n" type="color3" />
  <standard_surface name="SR_noise" type="surfaceshader">
    <input name="base_color" type="color3" nodename="n" />
  </standard_surface>
  <surfacematerial name="M_Noise" type="material">
    <input name="surfaceshader" type="surfaceshader" nodename="SR_noise" />
  </surfacematerial>
</materialx>`;

// The same material name in a second document, drawing a different node: the
// two must not merge their ignored lists.
const RAMP = `<materialx version="1.39">
  <ramp name="r" type="color3" />
  <standard_surface name="SR_ramp" type="surfaceshader">
    <input name="base_color" type="color3" nodename="r" />
  </standard_surface>
  <surfacematerial name="M_Noise" type="material">
    <input name="surfaceshader" type="surfaceshader" nodename="SR_ramp" />
  </surfacematerial>
</materialx>`;

// A channel folded through a multiply: the mapper does not fold it, so the
// node and the input it feeds both reach `ignored` and no surface is mapped.
const MIXED = `<materialx version="1.39">
  <nodegraph name="NG_Mixed">
    <image name="mtlximage1" type="color3">
      <input name="file" type="filename" value="tex/base.jpg" colorspace="srgb_texture" />
    </image>
    <multiply name="m" type="color3">
      <input name="in1" type="color3" nodename="mtlximage1" />
      <input name="in2" type="color3" value="0.5, 0.5, 0.5" />
    </multiply>
    <output name="base_color_output" type="color3" nodename="m" />
  </nodegraph>
  <standard_surface name="SR_Mixed" type="surfaceshader">
    <input name="base_color" type="color3" nodegraph="NG_Mixed" output="base_color_output" />
  </standard_surface>
  <surfacematerial name="M_Mixed" type="material">
    <input name="surfaceshader" type="surfaceshader" nodename="SR_Mixed" />
  </surfacematerial>
</materialx>`;

function info(materialName: string, filePath = FILE_PATH): MaterialInfo {
  return { name: "Mat", surface: null, mtlx_source: { file_path: filePath, material_name: materialName } };
}

function embedded(overrides: Partial<EmbeddedMtlx> = {}): EmbeddedMtlx {
  return {
    name: "Mat",
    surface_type: "standard_surface",
    constants: {},
    images: [],
    normal_maps: [],
    authored_inputs: [],
    node_types: ["standard_surface"],
    unresolved: [],
    ...overrides,
  };
}

function embeddedInfo(embedded_mtlx: EmbeddedMtlx, surface: PreviewSurface | null = null): MaterialInfo {
  return { name: "Mat", surface, embedded_mtlx };
}

const SURFACE: PreviewSurface = {
  diffuse_color: null,
  roughness: 0.5,
  metallic: null,
  opacity: null,
  normal: null,
  textures: [],
};

describe("applyMtlxResolution", () => {
  it("resolve_mtlx_file_reads_and_parses_once", async () => {
    const fetchDocument = vi.fn(async () => KING);
    const first = info("M_King_B");
    const second = info("M_King_W");

    const { resolved } = await applyMtlxResolution([first, second], { fetchDocument, coreUrl: CORE_URL });

    expect(fetchDocument).toHaveBeenCalledTimes(1);
    expect(fetchDocument).toHaveBeenCalledWith(FILE_PATH);
    expect(resolved[0].surface?.textures.map((texture) => texture.input)).toEqual([
      "diffuseColor",
      "metallic",
      "roughness",
      "normal",
    ]);
    expect(resolved[0].surface?.textures[0].file_path).toBe("/assets/king/tex/king_black_base_color.jpg");
    expect(resolved[1].surface?.textures.length).toBeGreaterThan(0);
    // A copy: the batch prefill shares one info object across every prim bound
    // to that material.
    expect(resolved[0]).not.toBe(first);
    expect(first.surface).toBeNull();
  });

  it("reports the node types and input names the channel path cannot represent", async () => {
    const { ignored } = await applyMtlxResolution([info("M_Noise", "/assets/noise.mtlx")], {
      fetchDocument: async () => NOISE,
      coreUrl: CORE_URL,
    });

    expect(ignored).toEqual([{ material: "M_Noise", ignored: ["base_color", "noise"] }]);
  });

  it("reports a folded node beside the channels it could not fold", async () => {
    const { resolved, ignored } = await applyMtlxResolution([info("M_Mixed", "/assets/mixed/m.mtlx")], {
      fetchDocument: async () => MIXED,
      coreUrl: CORE_URL,
    });

    // The image still reaches the channel payload; the fold that fed the base
    // colour is reported instead of applied.
    expect(resolved[0].surface?.textures[0].file_path).toBe("/assets/mixed/tex/base.jpg");
    expect(ignored).toEqual([{ material: "M_Mixed", ignored: ["multiply"] }]);
  });

  it("keeps a material the document does not spell", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { resolved, ignored } = await applyMtlxResolution([info("M_Absent")], {
      fetchDocument: async () => KING,
      coreUrl: CORE_URL,
    });

    expect(resolved[0].surface).toBeNull();
    expect(ignored).toEqual([]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("keeps the backend material when the document cannot be read, and warns once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchDocument = vi.fn(async () => {
      throw new Error("missing document");
    });
    // A path no earlier case parsed: the cache is per file, as in the app.
    const filePath = "/assets/missing/King_mat.mtlx";

    const { resolved, ignored, failed } = await applyMtlxResolution(
      [info("M_King_B", filePath), info("M_King_W", filePath)],
      { fetchDocument, coreUrl: CORE_URL },
    );

    expect(resolved.map((material) => material.surface)).toEqual([null, null]);
    expect(ignored).toEqual([]);
    // One entry per unreadable document, named by its basename: the notice
    // has to fit in one line.
    expect(failed).toEqual(["King_mat.mtlx"]);
    // One read per distinct file even on failure, and one warn for it.
    expect(fetchDocument).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("distinct_documents_are_requested_before_the_first_awaits", async () => {
    // Both reads must start together: each document costs one IPC and one
    // parse, and a serialized loop pays them one after the other.
    const started: string[] = [];
    const gates = new Map<string, (text: string) => void>();
    const fetchDocument = (filePath: string) => {
      started.push(filePath);
      return new Promise<string>((resolve) => gates.set(filePath, resolve));
    };
    const first = "/assets/prewarm/first.mtlx";
    const second = "/assets/prewarm/second.mtlx";

    const resolution = applyMtlxResolution([info("M_King_B", first), info("M_King_W", second)], {
      fetchDocument,
      coreUrl: CORE_URL,
    });

    expect(started).toEqual([first, second]);
    for (const [filePath, resolve] of gates) resolve(KING);
    // The results keep the input order, whatever order the reads settle in.
    expect((await resolution).resolved.map((material) => material.surface !== null)).toEqual([true, true]);
  });

  it("keeps the same material name of two documents apart", async () => {
    const { ignored } = await applyMtlxResolution(
      [info("M_Noise", "/assets/first.mtlx"), info("M_Noise", "/assets/second.mtlx")],
      {
        fetchDocument: async (filePath) => (filePath === "/assets/second.mtlx" ? RAMP : NOISE),
        coreUrl: CORE_URL,
      },
    );

    expect(ignored).toHaveLength(2);
    expect(ignored.map((entry) => entry.material)).toEqual(["M_Noise", "M_Noise"]);
    expect(ignored.map((entry) => entry.ignored)).toEqual(
      expect.arrayContaining([
        ["base_color", "noise"],
        ["base_color", "ramp"],
      ]),
    );
  });

  it("reads the document again after the cache is cleared", async () => {
    const fetchDocument = vi.fn(async () => KING);
    const deps = { fetchDocument, coreUrl: CORE_URL };
    // A path no earlier case parsed: the cache is per file, as in the app.
    const filePath = "/assets/cleared/King_mat.mtlx";

    await applyMtlxResolution([info("M_King_B", filePath)], deps);
    await applyMtlxResolution([info("M_King_B", filePath)], deps);
    expect(fetchDocument).toHaveBeenCalledTimes(1);

    clearMtlxCache();
    await applyMtlxResolution([info("M_King_B", filePath)], deps);
    expect(fetchDocument).toHaveBeenCalledTimes(2);
  });

  it("maps an embedded MaterialX graph and reports what it ignored", async () => {
    const fetchDocument = vi.fn(async () => KING);
    const first = embeddedInfo(
      embedded({
        constants: { base_color: { value: [0.1, 0.2, 0.3], type: "color3f" } },
        images: [{ name: "base_color", file_path: "/tex/base.jpg", color_space: "sRGB" }],
        authored_inputs: ["base_color", "coat"],
        node_types: ["multiply", "standard_surface"],
      }),
    );

    const { resolved, ignored } = await applyMtlxResolution([first], { fetchDocument });

    expect(fetchDocument).not.toHaveBeenCalled();
    expect(resolved[0].surface?.diffuse_color).toEqual({ type: "color3f", data: [0.1, 0.2, 0.3] });
    expect(resolved[0].surface?.textures).toHaveLength(1);
    expect(resolved[0].surface?.textures[0].file_path).toBe("/tex/base.jpg");
    expect(ignored).toEqual([{ material: "Mat", ignored: ["coat", "multiply"] }]);
  });

  it("leaves a UsdPreviewSurface in place and ignores the embedded graph", async () => {
    const fetchDocument = vi.fn(async () => KING);
    const first = embeddedInfo(
      embedded({ node_types: ["multiply", "standard_surface"], authored_inputs: ["base_color"] }),
      SURFACE,
    );

    const { resolved, ignored } = await applyMtlxResolution([first], { fetchDocument });

    expect(resolved[0].surface).toBe(SURFACE);
    expect(ignored).toEqual([]);
    expect(fetchDocument).not.toHaveBeenCalled();
  });

  it("keeps a gray surface when an embedded graph maps nothing, and still reports ignored facts", async () => {
    const first = embeddedInfo(
      embedded({
        node_types: ["multiply", "standard_surface"],
        authored_inputs: ["base_color"],
        unresolved: ["base_color"],
      }),
    );

    const { resolved, ignored } = await applyMtlxResolution([first], {
      fetchDocument: vi.fn(async () => KING),
    });

    expect(resolved[0].surface).toBeNull();
    expect(ignored).toEqual([{ material: "Mat", ignored: ["base_color", "multiply"] }]);
  });

  it("reports an authored surface input whose image has no file", async () => {
    const first = embeddedInfo(
      embedded({
        node_types: ["image", "standard_surface"],
        authored_inputs: ["base_color"],
        images: [],
      }),
    );

    const { resolved, ignored } = await applyMtlxResolution([first], {
      fetchDocument: vi.fn(async () => KING),
    });

    expect(resolved[0].surface).toBeNull();
    expect(ignored).toEqual([{ material: "Mat", ignored: ["base_color"] }]);
  });

  it("evicts a failed read so a later load retries", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchDocument = vi.fn(async () => {
      throw new Error("missing document");
    });
    const deps = { fetchDocument, coreUrl: CORE_URL };
    const filePath = "/assets/evict/King_mat.mtlx";

    await applyMtlxResolution([info("M_King_B", filePath)], deps);
    await applyMtlxResolution([info("M_King_B", filePath)], deps);

    expect(fetchDocument).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});

const IMAGE_COLOR = (file: string) => `<materialx version="1.39">
  <image name="img" type="color3">
    <input name="file" type="filename" value="${file}" colorspace="srgb_texture" />
  </image>
  <standard_surface name="SR_Img" type="surfaceshader">
    <input name="base_color" type="color3" nodename="img" />
  </standard_surface>
  <surfacematerial name="M_Img" type="material">
    <input name="surfaceshader" type="surfaceshader" nodename="SR_Img" />
  </surfacematerial>
</materialx>`;

describe("relative document paths", () => {
  it("joins a relative image once against a relative document folder", async () => {
    const { resolved } = await applyMtlxResolution([info("M_Img", "looks-rel-case-a/mat.mtlx")], {
      fetchDocument: async () => IMAGE_COLOR("tex/albedo.png"),
      coreUrl: CORE_URL,
    });

    expect(resolved[0].surface?.textures.find((texture) => texture.input === "diffuseColor")?.file_path).toBe(
      "looks-rel-case-a/tex/albedo.png",
    );
  });

  it("keeps an absolute image path when the document path is relative", async () => {
    const { resolved } = await applyMtlxResolution([info("M_Img", "looks-rel-case-b/mat.mtlx")], {
      fetchDocument: async () => IMAGE_COLOR("/shared/albedo.png"),
      coreUrl: CORE_URL,
    });

    expect(resolved[0].surface?.textures.find((texture) => texture.input === "diffuseColor")?.file_path).toBe(
      "/shared/albedo.png",
    );
  });
});
