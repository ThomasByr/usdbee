// Load-time resolution: one read + parse per document path (shared by every
// material of that file), mapped per material name onto the preview surface,
// and fail-soft when the document cannot be read. The real core parses the
// fixture text, the same way document.test.ts reads it.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyMtlxResolution, clearMtlxCache } from "./resolve";
import { viewerSettings } from "../state/viewerSettings.svelte";
import { notificationStore } from "../notifications/notificationStore.svelte";
import type { MaterialInfo } from "../stage/types";

// Generation is the cost the shader cache removes, so the number of calls is the
// observable: two loads of one document content must generate once.
const genCalls = vi.hoisted(() => ({ names: [] as string[] }));

vi.mock("./genShader", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./genShader")>();
  const generateEssl: typeof actual.generateEssl = (...args) => {
    genCalls.names.push(args[2]);
    return actual.generateEssl(...args);
  };
  return { ...actual, generateEssl };
});

const CORE_URL = new URL("../../../static/materialx/JsMaterialXCore.js", import.meta.url).href;
const GEN_URL = new URL("../../../static/materialx/JsMaterialXGenShader.js", import.meta.url).href;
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

// A node the channel mapper does not fold and the generator can draw. (Noise
// and ramp escalate too, but the generator rejects this build of them.)
const MULTIPLY = `<materialx version="1.39">
  <multiply name="m" type="color3">
    <input name="in1" type="color3" value="0.5, 0.25, 0.125" />
    <input name="in2" type="color3" value="0.5, 0.5, 0.5" />
  </multiply>
  <standard_surface name="SR_mul" type="surfaceshader">
    <input name="base_color" type="color3" nodename="m" />
  </standard_surface>
  <surfacematerial name="M_Mul" type="material">
    <input name="surfaceshader" type="surfaceshader" nodename="SR_mul" />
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

// Escalates (the multiply) with an image behind it: the generated uniforms must
// carry the image path joined against the document's folder.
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

// Escalates, but its only image declares no file: the generator publishes the
// sampler with no value, so the gate keeps the channel material.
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

function info(materialName: string, filePath = FILE_PATH): MaterialInfo {
  return { name: "Mat", surface: null, mtlx_source: { file_path: filePath, material_name: materialName } };
}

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
    // The noise document escalates, and this generator build rejects noise:
    // the channel path stays and the warning is expected.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { ignored } = await applyMtlxResolution([info("M_Noise", "/assets/noise.mtlx")], {
      fetchDocument: async () => NOISE,
      coreUrl: CORE_URL,
      genUrl: GEN_URL,
    });

    expect(ignored).toEqual([{ material: "M_Noise", ignored: ["base_color", "noise"] }]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("escalates_a_document_the_channels_cannot_draw_to_a_generated_shader", async () => {
    // The effective fidelity is auto: a node the channel path does not fold
    // asks the generator for ESSL, and the scene builder draws that instead.
    const { resolved, ignored } = await applyMtlxResolution([info("M_Mul", "/assets/multiply.mtlx")], {
      fetchDocument: async () => MULTIPLY,
      coreUrl: CORE_URL,
      genUrl: GEN_URL,
    });

    expect(resolved[0].mtlx_shader?.fragment).toContain("precision");
    expect(resolved[0].mtlx_shader?.vertex).not.toContain("#version");
    // The channel payload has nothing to draw here (the whole base colour is
    // the folded node), so the fallback stays the backend's gray.
    expect(resolved[0].surface).toBeNull();
    // A generated material is not approximated: the notice must not say it is.
    expect(ignored).toEqual([]);
  });

  it("answers_the_generated_uniforms_with_the_document_relative_images", async () => {
    const { resolved } = await applyMtlxResolution([info("M_Mixed", "/assets/mixed/m.mtlx")], {
      fetchDocument: async () => MIXED,
      coreUrl: CORE_URL,
      genUrl: GEN_URL,
    });

    // The image uniform is named after its node, and its path is joined the way
    // the channel path joins it.
    expect(resolved[0].mtlx_uniforms?.mtlximage1_file).toBe("/assets/mixed/tex/base.jpg");
    // A nodedef default, not three's zero: `base` at 0 would black out the base
    // colour the image feeds.
    expect(resolved[0].mtlx_uniforms?.base).toBe(1);
    expect(resolved[0].mtlx_uniforms?.mtlximage1_uv_scale).toEqual([1, 1]);
  });

  it("keeps_the_channel_material_when_a_uniform_has_no_value", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { resolved, downgraded, ignored } = await applyMtlxResolution(
      [info("M_Gate", "/assets/gate/g.mtlx")],
      { fetchDocument: async () => NO_IMAGE, coreUrl: CORE_URL, genUrl: GEN_URL },
    );

    // A shader that samples nothing is worse than the approximation: the gate
    // keeps the channels and names the uniform it could not answer.
    expect(resolved[0].mtlx_shader).toBeUndefined();
    expect(resolved[0].mtlx_uniforms).toBeUndefined();
    expect(downgraded).toHaveLength(1);
    expect(downgraded[0]?.material).toBe("M_Gate");
    expect(downgraded[0]?.reason).toContain("mtlximage1_file");
    // It is drawn by the channels, so it does belong in the approximation line.
    expect(ignored).toEqual([{ material: "M_Gate", ignored: ["base_color", "multiply"] }]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("keeps_the_channel_material_when_generation_fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    notificationStore.clearAll();

    // The core glue loads but has no generator: a clean rejection, not a crash.
    const { resolved } = await applyMtlxResolution([info("M_Mul", "/assets/unrelated.mtlx")], {
      fetchDocument: async () => MULTIPLY,
      coreUrl: CORE_URL,
      genUrl: CORE_URL,
    });

    expect(resolved[0].mtlx_shader).toBeUndefined();
    expect(warn).toHaveBeenCalled();
    // No uniform gate explains this one, so the approximation line alone would
    // leave the user thinking the channels are all the document needed.
    expect(notificationStore.toasts).toHaveLength(1);
    expect(notificationStore.toasts[0].kind).toBe("warning");
    expect(notificationStore.toasts[0].text).toContain("channel approximation");
    warn.mockRestore();
  });

  it("coalesces a repeated generation failure into one warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    notificationStore.clearAll();

    // A document with many failing materials must not stack a pile of toasts.
    await applyMtlxResolution([info("M_Mul", "/assets/repeat.mtlx"), info("M_Mul", "/assets/repeat.mtlx")], {
      fetchDocument: async () => MULTIPLY,
      coreUrl: CORE_URL,
      genUrl: CORE_URL,
    });

    expect(notificationStore.toasts).toHaveLength(1);
    expect(notificationStore.toasts[0].count).toBe(2);
    warn.mockRestore();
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
    // Both documents escalate and the generator rejects noise and ramp, so the
    // warning is expected; this test is about the notice lists only.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ignored } = await applyMtlxResolution(
      [info("M_Noise", "/assets/first.mtlx"), info("M_Noise", "/assets/second.mtlx")],
      {
        fetchDocument: async (filePath) => (filePath === "/assets/second.mtlx" ? RAMP : NOISE),
        coreUrl: CORE_URL,
        genUrl: GEN_URL,
      },
    );
    warn.mockRestore();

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

  it("generates one material once for two loads of the same document", async () => {
    const deps = { fetchDocument: async () => MIXED, coreUrl: CORE_URL, genUrl: GEN_URL };
    const filePath = "/assets/shared/mixed.mtlx";
    genCalls.names.length = 0;

    const first = await applyMtlxResolution([info("M_Mixed", filePath)], deps);
    // What the next scene load does: the parse goes, the generated sources stay.
    clearMtlxCache();
    const second = await applyMtlxResolution([info("M_Mixed", filePath)], deps);

    expect(genCalls.names.filter((name) => name === "M_Mixed")).toHaveLength(1);
    expect(first.resolved[0].mtlx_shader).toBeDefined();
    expect(second.resolved[0].mtlx_shader).toEqual(first.resolved[0].mtlx_shader);
    expect(second.resolved[0].mtlx_uniforms).toEqual(first.resolved[0].mtlx_uniforms);
  });

  it("regenerates after the document's text changes", async () => {
    const filePath = "/assets/re-exported/mixed.mtlx";
    let text = MIXED;
    const deps = { fetchDocument: async () => text, coreUrl: CORE_URL, genUrl: GEN_URL };
    genCalls.names.length = 0;

    const before = await applyMtlxResolution([info("M_Mixed", filePath)], deps);
    // Same path, new content, and the parse goes as it does at the next load: a
    // cache keyed by the path alone would still serve the old source here.
    text = MIXED.replaceAll("multiply", "add");
    clearMtlxCache();
    const after = await applyMtlxResolution([info("M_Mixed", filePath)], deps);

    expect(genCalls.names.filter((name) => name === "M_Mixed")).toHaveLength(2);
    expect(after.resolved[0].mtlx_shader?.fragment).not.toEqual(before.resolved[0].mtlx_shader?.fragment);
  });
});

// The fidelity is the user's setting, not a constant: every case here asks for
// one mode explicitly and checks the answer follows it.
describe("the material fidelity setting", () => {
  afterEach(() => {
    viewerSettings.materialFidelity = "auto";
  });

  it("channels_only_keeps_the_channel_material_for_a_document_that_needs_generation", async () => {
    viewerSettings.materialFidelity = "channels";

    const { resolved, ignored } = await applyMtlxResolution([info("M_Mixed", "/assets/channels/m.mtlx")], {
      fetchDocument: async () => MIXED,
      coreUrl: CORE_URL,
      genUrl: GEN_URL,
    });

    expect(resolved[0].mtlx_shader).toBeUndefined();
    expect(resolved[0].mtlx_uniforms).toBeUndefined();
    // Drawn by the channels, so its lost node belongs in the notice.
    expect(ignored).toEqual([{ material: "M_Mixed", ignored: ["multiply"] }]);
  });

  it("generated_draws_a_document_the_channels_could_map", async () => {
    viewerSettings.materialFidelity = "generated";

    const { resolved, ignored } = await applyMtlxResolution(
      [info("M_King_B", "/assets/fidelity/King_mat.mtlx")],
      { fetchDocument: async () => KING, coreUrl: CORE_URL, genUrl: GEN_URL },
    );

    expect(resolved[0].mtlx_shader?.fragment).toContain("precision");
    // A generated material draws what it lost, so it is not approximated.
    expect(ignored).toEqual([]);
  });

  it("a_change_of_the_setting_re_resolves_the_same_document", async () => {
    // The anti-dead-control test: the same path and text answer the channel
    // material, then the generated one, with no cache clear between them.
    const deps = {
      fetchDocument: async () => MIXED,
      coreUrl: CORE_URL,
      genUrl: GEN_URL,
    };
    const filePath = "/assets/switch/m.mtlx";

    viewerSettings.materialFidelity = "channels";
    const before = await applyMtlxResolution([info("M_Mixed", filePath)], deps);
    expect(before.resolved[0].mtlx_shader).toBeUndefined();

    viewerSettings.materialFidelity = "generated";
    const after = await applyMtlxResolution([info("M_Mixed", filePath)], deps);
    expect(after.resolved[0].mtlx_shader?.fragment).toContain("precision");
  });
});
