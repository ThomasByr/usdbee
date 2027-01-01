import { beforeEach, describe, expect, it, vi } from "vitest";
import { afterEach } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { invoke } from "@tauri-apps/api/core";
import { stageState } from "./stageState.svelte";
import type { PrimVariantSets } from "./types";
import { renderState } from "../render/renderState.svelte";
import { notificationStore } from "../notifications/notificationStore.svelte";

const info = { path: "/a.usda", stage_id: 7 };
const details = { path: "/A" } as never;

const mockedInvoke = vi.mocked(invoke);

// The real MaterialX core parses this document, so the popover path runs the
// same resolver the load does (vite.config.js serves /materialx in tests).
const KING = readFileSync(
  fileURLToPath(new URL("../materialx/fixtures/King_mat.mtlx", import.meta.url)),
  "utf8",
);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

beforeEach(() => {
  mockedInvoke.mockReset();
  notificationStore.clearAll();
  stageState.selectedPath = null;
  stageState.selectionScrollPath = null;
  stageState.variantInventory = [];
  stageState.variantBaseline = {};
});

describe("stageState", () => {
  it("clears the previous selection before the second load, even if it rejects", async () => {
    mockedInvoke.mockResolvedValueOnce(info).mockResolvedValueOnce([]).mockResolvedValueOnce(details);
    await stageState.loadStage("/a.usda");
    await stageState.selectPrim("/A");

    expect(stageState.selectedPath).toBe("/A");
    expect(stageState.details).not.toBeNull();

    mockedInvoke.mockRejectedValueOnce("bad stage");

    await stageState.loadStage("/b.usda");

    expect(stageState.selectedPath).toBeNull();
    expect(stageState.details).toBeNull();
    expect(stageState.status).toBe("error");
    expect(stageState.error).toBe("bad stage");
  });

  it("refreshes the current selection at a newer render time", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    renderState.time = 1;
    mockedInvoke.mockResolvedValueOnce(details);
    await stageState.selectPrim("/A");
    renderState.time = 2;
    mockedInvoke.mockResolvedValueOnce(details);

    const refresh = (stageState as any).refreshSelectedDetails;
    expect(refresh).toBeTypeOf("function");
    await refresh.call(stageState);

    expect(mockedInvoke).toHaveBeenLastCalledWith("get_prim_details", { stageId: 7, path: "/A", time: 2 });
  });

  it("suppresses the inspector refresh while playing and refreshes once on pause", async () => {
    // The per-step details refresh costs ~205 ms of stage
    // work; while the playhead auto-advances it must not run at all, and
    // pausing refreshes exactly once. Values go stale during playback
    // by design.
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    mockedInvoke.mockResolvedValueOnce(details);
    await stageState.selectPrim("/A");
    mockedInvoke.mockClear();

    for (let i = 0; i < 5; i++) stageState.onStageTimeChanged(true);
    expect(mockedInvoke).not.toHaveBeenCalled();

    stageState.onPlaybackPaused();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(mockedInvoke.mock.calls.filter(([cmd]) => cmd === "get_prim_details")).toHaveLength(1);

    // A second pause hook must not refresh again.
    mockedInvoke.mockClear();
    stageState.onPlaybackPaused();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("suppresses the inspector refresh during a paused timeline drag", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    mockedInvoke.mockResolvedValueOnce(details);
    await stageState.selectPrim("/A");
    mockedInvoke.mockClear();
    mockedInvoke.mockResolvedValue(details);

    for (let i = 0; i < 5; i++) stageState.onStageTimeChanged(false, true);
    for (let i = 0; i < 5; i++) await Promise.resolve();

    expect(mockedInvoke).not.toHaveBeenCalled();

    // Leave suppression off for the next test.
    stageState.onPlaybackPaused();
  });

  it("runs exactly one catch-up refresh when a paused timeline drag ends", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    mockedInvoke.mockResolvedValueOnce(details);
    await stageState.selectPrim("/A");
    stageState.onStageTimeChanged(false, true);
    mockedInvoke.mockClear();
    mockedInvoke.mockResolvedValue(details);

    stageState.onPlaybackPaused();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(mockedInvoke.mock.calls.filter(([cmd]) => cmd === "get_prim_details")).toHaveLength(1);

    mockedInvoke.mockClear();
    stageState.onPlaybackPaused();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("still refreshes on a non-drag time change", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    mockedInvoke.mockResolvedValueOnce(details);
    await stageState.selectPrim("/A");
    mockedInvoke.mockClear();
    mockedInvoke.mockResolvedValue(details);

    stageState.onStageTimeChanged(false);
    for (let i = 0; i < 5; i++) await Promise.resolve();

    expect(mockedInvoke.mock.calls.filter(([cmd]) => cmd === "get_prim_details")).toHaveLength(1);
  });

  it("refreshes on selection change even while the per-step refresh is suppressed", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    stageState.onStageTimeChanged(true); // playback suppression on
    mockedInvoke.mockClear();

    mockedInvoke.mockResolvedValueOnce(details);
    await stageState.selectPrim("/A");

    expect(mockedInvoke).toHaveBeenCalledWith("get_prim_details", {
      stageId: 7,
      path: "/A",
      time: renderState.time,
    });
  });

  it("coalesces overlapping refreshes and re-runs with the latest time", async () => {
    // In-flight guard: rapid triggers (scrub storms while paused) must not
    // pile get_prim_details requests onto the stage actor; the last
    // dropped trigger re-runs once the active refresh lands.
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    mockedInvoke.mockResolvedValueOnce(details);
    await stageState.selectPrim("/A");
    renderState.time = 1;

    const slow = deferred<never>();
    mockedInvoke.mockReturnValueOnce(slow.promise);
    const first = stageState.refreshSelectedDetails();
    stageState.onStageTimeChanged(false); // dropped while in flight, re-run pending
    renderState.time = 9;
    slow.resolve(details);
    await first;
    for (let i = 0; i < 5; i++) await Promise.resolve();

    expect(mockedInvoke).toHaveBeenLastCalledWith("get_prim_details", { stageId: 7, path: "/A", time: 9 });
  });

  it("re-runs an awaited refresh when a younger selectPrim superseded its fetch", async () => {
    // The supersede hole: the awaited refresh's payload assignment is
    // dropped when a younger selectPrim is in flight, but the promise
    // still resolved — the gizmo commit then authored from stale details
    // (the rotate-reverted-the-move bug). The refresh must re-run until
    // an assignment actually applies.
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    const old = { path: "/A", marker: "old" } as never;
    mockedInvoke.mockResolvedValueOnce(old);
    await stageState.selectPrim("/A");
    expect(stageState.details).toEqual(old);

    const mine = deferred<never>();
    const other = deferred<never>();
    const fresh = { path: "/A", marker: "fresh" } as never;
    mockedInvoke
      .mockReturnValueOnce(mine.promise)
      .mockReturnValueOnce(other.promise)
      .mockResolvedValueOnce(fresh);

    const refresh = stageState.refreshSelectedDetails();
    void stageState.selectPrim("/A");

    mine.resolve({ path: "/A", marker: "mine" } as never);
    await refresh;
    // mine was superseded and dropped: the re-run's payload must be what
    // an awaiting caller sees, not the pre-refresh `old`.
    expect(stageState.details).toEqual(fresh);

    other.resolve({ path: "/A", marker: "other" } as never);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    // The younger selectPrim's generation is now older than the re-run's:
    // its late payload must not overwrite the fresh details.
    expect(stageState.details).toEqual(fresh);
  });

  it("does not resolve an overlapping refresh before fresh details land", async () => {
    // The gizmo commit awaits this refresh before reading the local
    // transform: a caller landing mid-flight must not get the promise of a
    // dedupe no-op, or it authors its delta from the stale payload.
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    const stale = { path: "/A", marker: "stale" } as never;
    mockedInvoke.mockResolvedValueOnce(stale);
    await stageState.selectPrim("/A");

    const fresh = { path: "/A", marker: "fresh" } as never;
    const slow = deferred<never>();
    mockedInvoke.mockResolvedValue(fresh);
    mockedInvoke.mockReturnValueOnce(slow.promise);

    const first = stageState.refreshSelectedDetails();
    const second = stageState.refreshSelectedDetails();
    let settled = false;
    void second.then(() => (settled = true));
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(settled).toBe(false);

    slow.resolve(fresh);
    await Promise.all([first, second]);
    expect(stageState.details).toEqual(fresh);
  });

  it("adopts a backend-opened stage without a tree walk (inventory only)", async () => {
    mockedInvoke.mockResolvedValueOnce([]);
    await stageState.adoptOpenedStage(info as never);
    await flushAsync();

    expect(stageState.stageInfo).toEqual(info);
    expect(stageState.status).toBe("ready");
    expect(stageState.tree).toEqual([]);
    expect(mockedInvoke).toHaveBeenCalledWith("list_variant_sets", { stageId: 7 });
    expect(mockedInvoke).not.toHaveBeenCalledWith("get_stage_tree", expect.anything());
  });

  it("clears the notice channel when a stage is adopted", async () => {
    notificationStore.push({ kind: "error", text: "from the previous stage" });

    await stageState.adoptOpenedStage(info as never);

    expect(notificationStore.toasts).toEqual([]);
    expect(notificationStore.history).toEqual([]);
  });

  it("clears the notice channel when a stage loads", async () => {
    notificationStore.push({ kind: "error", text: "from the previous stage" });
    mockedInvoke.mockResolvedValueOnce(info);

    await stageState.loadStage("/a.usda");

    expect(notificationStore.history).toEqual([]);
  });

  it("deselectPrim drops the pending tree reveal target", () => {
    stageState.revealInTree("/World/A");
    expect(stageState.selectionScrollPath).toBe("/World/A");

    stageState.deselectPrim();

    expect(stageState.selectionScrollPath).toBeNull();
  });

  it("loadStage drops the previous stage's tree reveal target", async () => {
    stageState.revealInTree("/World/A");
    mockedInvoke.mockResolvedValueOnce(info);

    await stageState.loadStage("/b.usda");

    expect(stageState.selectionScrollPath).toBeNull();
  });

  it("clear drops the pending tree reveal target", () => {
    stageState.revealInTree("/World/A");

    stageState.clear();

    expect(stageState.selectionScrollPath).toBeNull();
  });

  it("adoptOpenedStage drops the previous stage's tree reveal target", async () => {
    stageState.revealInTree("/World/A");
    mockedInvoke.mockResolvedValueOnce([]);

    await stageState.adoptOpenedStage({ ...info, stage_id: 8 } as never);

    expect(stageState.selectionScrollPath).toBeNull();
  });

  it("does not let a stale selection repopulate details after a newer load", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");

    const staleDetails = deferred<never>();
    mockedInvoke.mockReturnValueOnce(staleDetails.promise);
    const selection = stageState.selectPrim("/Old");

    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/b.usda");
    staleDetails.resolve(details);
    await selection;

    expect(stageState.selectedPath).toBeNull();
    expect(stageState.details).toBeNull();
  });

  it("does not commit a stale load after a newer load finishes", async () => {
    const staleInfo = deferred<never>();
    mockedInvoke.mockReturnValueOnce(staleInfo.promise);
    const staleLoad = stageState.loadStage("/old.usda");

    const currentInfo = { path: "/new.usda", stage_id: 8 };
    mockedInvoke.mockResolvedValueOnce(currentInfo);
    await stageState.loadStage("/new.usda");

    staleInfo.resolve(info as never);
    await staleLoad;

    expect(stageState.stageInfo).toEqual(currentInfo);
    expect(stageState.status).toBe("ready");
  });

  it("setAttributeValue forwards the time argument, including null", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    await stageState.selectPrim("/A");
    mockedInvoke.mockResolvedValue(undefined);
    const value = { type: "double3", data: [1, 2, 3] };

    // Default: the viewer's current time code.
    renderState.time = 7;
    await stageState.setAttributeValue("xformOp:translate", value as never);
    expect(mockedInvoke).toHaveBeenLastCalledWith("set_attribute_value", {
      stageId: 7,
      path: "/A",
      name: "xformOp:translate",
      value,
      time: 7,
    });

    // Explicit time codes reach the backend unchanged.
    await stageState.setAttributeValue("xformOp:translate", value as never, 42);
    expect(mockedInvoke).toHaveBeenLastCalledWith("set_attribute_value", {
      stageId: 7,
      path: "/A",
      name: "xformOp:translate",
      value,
      time: 42,
    });

    // null authors the default (uniform attributes like xformOpOrder must
    // never receive a time sample); Tauri's serde maps JSON null -> None.
    const order = { type: "token_array", data: ["xformOp:translate"] };
    await stageState.setAttributeValue("xformOpOrder", order as never, null);
    expect(mockedInvoke).toHaveBeenLastCalledWith("set_attribute_value", {
      stageId: 7,
      path: "/A",
      name: "xformOpOrder",
      value: order,
      time: null,
    });
  });

  it("setAttributeValue authors an explicit path without touching the selection", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    await stageState.selectPrim("/A");
    mockedInvoke.mockResolvedValue(undefined);
    const value = { type: "color3f_array", data: [[1, 0, 0]] };

    const error = await stageState.setAttributeValue("primvars:displayColor", value as never, null, "/B");

    expect(error).toBeNull();
    expect(mockedInvoke).toHaveBeenLastCalledWith("set_attribute_value", {
      stageId: 7,
      path: "/B",
      name: "primvars:displayColor",
      value,
      time: null,
    });
    expect(stageState.selectedPath).toBe("/A");
  });

  it("setAttributeValues sends the whole write list in one call", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    await stageState.selectPrim("/A");
    mockedInvoke.mockResolvedValue(undefined);
    const writes = [
      { name: "xformOp:translate", value: { type: "vec3d", data: [1, 2, 3] }, time: 7 },
      { name: "xformOpOrder", value: { type: "token_array", data: ["xformOp:translate"] }, time: null },
    ];

    const error = await stageState.setAttributeValues(writes);

    expect(error).toBeNull();
    expect(mockedInvoke).toHaveBeenLastCalledWith("set_attribute_values", {
      stageId: 7,
      path: "/A",
      writes,
      clearNames: [],
    });

    stageState.deselectPrim();
    expect(await stageState.setAttributeValues(writes)).toBe("no prim selected");
  });

  it("setPrimMetadata authors an explicit path and surfaces backend errors", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    mockedInvoke.mockResolvedValue(undefined);

    const error = await stageState.setPrimMetadata("visibility", { type: "token", data: "invisible" }, "/B");

    expect(error).toBeNull();
    expect(mockedInvoke).toHaveBeenCalledWith("set_prim_metadata", {
      stageId: 7,
      path: "/B",
      key: "visibility",
      value: { type: "token", data: "invisible" },
    });

    mockedInvoke.mockRejectedValueOnce("prim not found: /B");
    expect(await stageState.setPrimMetadata("visibility", { type: "token", data: "inherited" }, "/B")).toBe(
      "prim not found: /B",
    );
  });

  it("fetchPrimDetails reads an arbitrary prim without changing the selection", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    await stageState.selectPrim("/A");
    renderState.time = 5;
    const remote = { path: "/B", attributes: [], metadata: [], variant_sets: [], composition_arcs: [] };
    mockedInvoke.mockResolvedValueOnce(remote);

    const details = await stageState.fetchPrimDetails("/B");

    expect(details).toEqual(remote);
    expect(mockedInvoke).toHaveBeenLastCalledWith("get_prim_details", { stageId: 7, path: "/B", time: 5 });
    expect(stageState.selectedPath).toBe("/A");
    expect(stageState.details).not.toEqual(remote);
  });

  it("fetchPrimDetails returns null instead of throwing", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    mockedInvoke.mockRejectedValueOnce("prim not found: /B");

    expect(await stageState.fetchPrimDetails("/B")).toBeNull();
  });

  it("getMaterialInfo returns the material data and null on error", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    const bound = { name: "Mat", surface: null };

    mockedInvoke.mockResolvedValueOnce(bound);
    expect(await stageState.getMaterialInfo("/B")).toEqual(bound);
    expect(mockedInvoke).toHaveBeenLastCalledWith("get_material_data", { stageId: 7, path: "/B" });

    mockedInvoke.mockRejectedValueOnce("prim not found: /B");
    expect(await stageState.getMaterialInfo("/B")).toBeNull();
  });

  it("appearance_material_data_resolves_a_materialx_source", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    const source = { file_path: "/assets/king/King_mat.mtlx", material_name: "M_King_B" };
    // What get_material_data answers for a binding into a document: the prim's
    // own name, no surface, and the source.
    mockedInvoke.mockImplementation((async (cmd: string) => {
      if (cmd === "get_material_data") return { name: "King", surface: null, mtlx_source: source };
      if (cmd === "get_mtlx_document") return KING;
      throw new Error(`unexpected command: ${cmd}`);
    }) as never);

    const material = await stageState.getMaterialInfo("/B");

    expect(material?.surface).not.toBeNull();
    expect(material?.name).toBe("M_King_B");
    expect(material?.mtlx_source).toEqual(source);
  });

  it("appearance_material_data_resolves_an_embedded_materialx_graph", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    const embedded = {
      name: "Mat",
      surface_type: "standard_surface",
      constants: { base_color: { value: [0, 1, 0], type: "color3f" } },
      images: [],
      normal_maps: [],
      authored_inputs: ["base_color"],
      node_types: ["standard_surface"],
      unresolved: [],
    };
    mockedInvoke.mockImplementation((async (cmd: string) => {
      if (cmd === "get_material_data") return { name: "Mat", surface: null, embedded_mtlx: embedded };
      throw new Error(`unexpected command: ${cmd}`);
    }) as never);

    const material = await stageState.getMaterialInfo("/B");

    expect(material?.surface?.diffuse_color).toEqual({ type: "color3f", data: [0, 1, 0] });
    expect(mockedInvoke.mock.calls.map(([cmd]) => cmd)).toEqual([
      "open_usd_path",
      "list_variant_sets",
      "get_material_data",
    ]);
  });

  it("appearance_material_data_keeps_the_backend_answer_on_failure", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const answer = {
      name: "King",
      surface: null,
      mtlx_source: { file_path: "/assets/missing/King_mat.mtlx", material_name: "M_King_B" },
    };
    mockedInvoke.mockImplementation((async (cmd: string) => {
      if (cmd === "get_material_data") return answer;
      if (cmd === "get_mtlx_document") throw new Error("document is gone");
      throw new Error(`unexpected command: ${cmd}`);
    }) as never);

    expect(await stageState.getMaterialInfo("/B")).toEqual(answer);
    warn.mockRestore();
  });

  it("clear resets the whole stage state for the no-stage empty view", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    await stageState.selectPrim("/A");

    stageState.clear();

    expect(stageState.activeStageId).toBe(0);
    expect(stageState.stageInfo).toBeNull();
    expect(stageState.tree).toEqual([]);
    expect(stageState.selectedPath).toBeNull();
    expect(stageState.details).toBeNull();
    expect(stageState.status).toBe("idle");
    expect(stageState.error).toBeNull();
    expect(notificationStore.history).toEqual([]);
  });

  it("clear invalidates an in-flight tree fetch", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    const staleTree = deferred<never>();
    mockedInvoke.mockReturnValueOnce(staleTree.promise);
    const fetch = stageState.ensureTree();

    stageState.clear();
    staleTree.resolve([] as never);
    await fetch;

    expect(stageState.stageInfo).toBeNull();
    expect(stageState.tree).toEqual([]);
    expect(stageState.status).toBe("idle");
  });

  it("ensureTree fetches once per stage epoch and shares the in-flight call", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    mockedInvoke.mockClear();
    const tree = [{ path: "/World" }];
    mockedInvoke.mockResolvedValueOnce(tree as never);

    await Promise.all([stageState.ensureTree(), stageState.ensureTree()]);

    expect(mockedInvoke.mock.calls.filter(([cmd]) => cmd === "get_stage_tree")).toHaveLength(1);
    expect(stageState.tree).toEqual(tree);

    // Cached for the epoch: a later panel mount is free.
    await stageState.ensureTree();
    expect(mockedInvoke.mock.calls.filter(([cmd]) => cmd === "get_stage_tree")).toHaveLength(1);
  });

  it("a tree failure surfaces on treeError without failing the stage", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    mockedInvoke.mockRejectedValueOnce("walk failed");

    await stageState.ensureTree();

    expect(stageState.treeError).toBe("walk failed");
    expect(stageState.status).toBe("ready");

    mockedInvoke.mockResolvedValueOnce([{ path: "/World" }] as never);
    await stageState.ensureTree();

    expect(stageState.treeError).toBeNull();
    expect(stageState.tree).toEqual([{ path: "/World" }]);
  });

  it("an edit landing mid-fetch refetches after the in-flight tree lands", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    mockedInvoke.mockClear();
    const preEdit = deferred<never>();
    mockedInvoke.mockReturnValueOnce(preEdit.promise);
    const initial = stageState.ensureTree();
    const postEdit = [{ path: "/World/New" }];
    mockedInvoke.mockResolvedValueOnce(postEdit as never);

    const refresh = stageState.refreshAfterEdit();
    preEdit.resolve([{ path: "/World" }] as never);
    await Promise.all([initial, refresh]);

    expect(mockedInvoke.mock.calls.filter(([cmd]) => cmd === "get_stage_tree")).toHaveLength(2);
    expect(stageState.tree).toEqual(postEdit);
  });

  it("a stage edit leaves a never-opened tree alone", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    mockedInvoke.mockClear();

    await stageState.refreshAfterEdit();

    expect(mockedInvoke).not.toHaveBeenCalledWith("get_stage_tree", expect.anything());
  });

  it("drops a stale edit refresh after the active stage changes", async () => {
    mockedInvoke.mockResolvedValueOnce(info).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await stageState.loadStage("/a.usda");
    await stageState.ensureTree();
    const staleTree = deferred<never>();
    mockedInvoke.mockReturnValueOnce(staleTree.promise);

    const refresh = stageState.refreshAfterEdit();
    await stageState.adoptOpenedStage({ ...info, stage_id: 8 } as never);
    staleTree.resolve([{ path: "/Old" }] as never);
    await refresh;

    expect(stageState.activeStageId).toBe(8);
    expect(stageState.tree).toEqual([]);
  });

  it("refreshAfterEdit refetches a loaded tree and re-selects the prim", async () => {
    mockedInvoke
      .mockResolvedValueOnce(info)
      .mockResolvedValueOnce([]) // load-time inventory refresh
      .mockResolvedValueOnce([]) // ensureTree
      .mockResolvedValueOnce(details); // selectPrim
    await stageState.loadStage("/a.usda");
    await stageState.ensureTree();
    renderState.time = 3;
    await stageState.selectPrim("/A");

    mockedInvoke
      .mockResolvedValueOnce([]) // get_stage_tree
      .mockResolvedValueOnce(details) // get_prim_details
      .mockResolvedValueOnce([]); // list_variant_sets
    await stageState.refreshAfterEdit();

    expect(mockedInvoke).toHaveBeenCalledWith("get_stage_tree", { stageId: 7 });
    expect(mockedInvoke).toHaveBeenCalledWith("get_prim_details", { stageId: 7, path: "/A", time: 3 });
    expect(mockedInvoke).toHaveBeenLastCalledWith("list_variant_sets", { stageId: 7 });
  });

  it("load populates the variant inventory asynchronously without blocking ready", async () => {
    const inventory: PrimVariantSets[] = [
      { path: "/A", sets: [{ name: "color", authored_selection: "blue", options: ["red", "blue"] }] },
    ];
    mockedInvoke.mockResolvedValueOnce(info);
    const listCall = deferred<PrimVariantSets[]>();
    mockedInvoke.mockReturnValueOnce(listCall.promise);

    await stageState.loadStage("/a.usda");

    expect(stageState.status).toBe("ready");
    expect(stageState.variantInventory).toEqual([]);
    expect(stageState.variantBaseline).toEqual({});
    expect(mockedInvoke).toHaveBeenCalledWith("list_variant_sets", { stageId: 7 });

    listCall.resolve(inventory);
    await flushAsync();

    expect(stageState.variantInventory).toEqual(inventory);
    expect(stageState.variantBaseline).toEqual({ "/A": { color: "blue" } });
    expect(stageState.hasVariantOverrides()).toBe(false);
  });

  it("keeps the stage ready with an empty inventory when list_variant_sets fails", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    mockedInvoke.mockRejectedValueOnce("walk failed");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await stageState.loadStage("/a.usda");
    await flushAsync();

    expect(stageState.status).toBe("ready");
    expect(stageState.error).toBeNull();
    expect(stageState.variantInventory).toEqual([]);
    expect(stageState.variantBaseline).toEqual({});
    expect(stageState.hasVariantOverrides()).toBe(false);
    warn.mockRestore();
  });

  it("keeps the open-time baseline across refreshes and treats newly appeared sets as first-seen", async () => {
    const initial: PrimVariantSets[] = [
      { path: "/A", sets: [{ name: "color", authored_selection: "blue", options: ["red", "blue"] }] },
    ];
    mockedInvoke.mockResolvedValueOnce(info).mockResolvedValueOnce(initial);
    await stageState.loadStage("/a.usda");
    await flushAsync();

    const withNewSet: PrimVariantSets[] = [
      {
        path: "/A",
        sets: [
          { name: "color", authored_selection: "blue", options: ["red", "blue"] },
          { name: "size", authored_selection: "S", options: ["S", "M"] },
        ],
      },
    ];
    mockedInvoke.mockResolvedValueOnce(withNewSet);
    await stageState.refreshVariantInventory();

    expect(stageState.variantInventory).toEqual(withNewSet);
    expect(stageState.variantBaseline).toEqual({ "/A": { color: "blue", size: "S" } });
    expect(stageState.hasVariantOverrides()).toBe(false);

    stageState.variantInventory = [
      { path: "/New", sets: [{ name: "kind", authored_selection: "b", options: ["a", "b"] }] },
    ];
    expect(stageState.hasVariantOverrides()).toBe(false);
  });

  it("detects variant overrides including a cleared selection", async () => {
    const baselineInventory: PrimVariantSets[] = [
      { path: "/A", sets: [{ name: "color", authored_selection: "blue", options: ["red", "blue"] }] },
    ];
    mockedInvoke.mockResolvedValueOnce(info).mockResolvedValueOnce(baselineInventory);
    await stageState.loadStage("/a.usda");
    await flushAsync();
    expect(stageState.hasVariantOverrides()).toBe(false);

    mockedInvoke.mockResolvedValueOnce([
      { path: "/A", sets: [{ name: "color", authored_selection: "red", options: ["red", "blue"] }] },
    ]);
    await stageState.refreshVariantInventory();
    expect(stageState.hasVariantOverrides()).toBe(true);

    mockedInvoke.mockResolvedValueOnce([
      { path: "/A", sets: [{ name: "color", authored_selection: null, options: ["red", "blue"] }] },
    ]);
    await stageState.refreshVariantInventory();
    expect(stageState.hasVariantOverrides()).toBe(true);
  });

  it("detects an override when a cleared baseline selection becomes authored", async () => {
    mockedInvoke
      .mockResolvedValueOnce(info)
      .mockResolvedValueOnce([
        { path: "/A", sets: [{ name: "color", authored_selection: null, options: ["red", "blue"] }] },
      ]);
    await stageState.loadStage("/a.usda");
    await flushAsync();
    expect(stageState.variantBaseline).toEqual({ "/A": { color: null } });
    expect(stageState.hasVariantOverrides()).toBe(false);

    mockedInvoke.mockResolvedValueOnce([
      { path: "/A", sets: [{ name: "color", authored_selection: "blue", options: ["red", "blue"] }] },
    ]);
    await stageState.refreshVariantInventory();
    expect(stageState.hasVariantOverrides()).toBe(true);
  });

  it("ignores a stale inventory response after the load epoch moved on", async () => {
    const stale = deferred<PrimVariantSets[]>();
    mockedInvoke.mockResolvedValueOnce(info);
    mockedInvoke.mockReturnValueOnce(stale.promise);
    await stageState.loadStage("/a.usda");

    mockedInvoke.mockResolvedValueOnce({ ...info, stage_id: 8 });
    mockedInvoke.mockResolvedValueOnce([]);
    await stageState.loadStage("/b.usda");
    await flushAsync();

    stale.resolve([{ path: "/A", sets: [{ name: "color", authored_selection: "blue", options: ["blue"] }] }]);
    await flushAsync();

    expect(stageState.activeStageId).toBe(8);
    expect(stageState.variantInventory).toEqual([]);
    expect(stageState.variantBaseline).toEqual({});
  });

  it("clear resets the variant inventory and baseline", async () => {
    mockedInvoke
      .mockResolvedValueOnce(info)
      .mockResolvedValueOnce([
        { path: "/A", sets: [{ name: "color", authored_selection: "blue", options: ["blue"] }] },
      ]);
    await stageState.loadStage("/a.usda");
    await flushAsync();
    expect(stageState.variantInventory).not.toEqual([]);

    stageState.clear();

    expect(stageState.variantInventory).toEqual([]);
    expect(stageState.variantBaseline).toEqual({});
  });

  it("adoptOpenedStage resets the variant state and refreshes for the new epoch", async () => {
    mockedInvoke
      .mockResolvedValueOnce(info)
      .mockResolvedValueOnce([
        { path: "/A", sets: [{ name: "color", authored_selection: "blue", options: ["blue"] }] },
      ]);
    await stageState.loadStage("/a.usda");
    await flushAsync();

    const adoptedInventory: PrimVariantSets[] = [
      { path: "/B", sets: [{ name: "size", authored_selection: "M", options: ["S", "M"] }] },
    ];
    const listCall = deferred<PrimVariantSets[]>();
    mockedInvoke.mockReturnValueOnce(listCall.promise);
    await stageState.adoptOpenedStage({ ...info, stage_id: 8 } as never);

    expect(stageState.variantInventory).toEqual([]);
    expect(stageState.variantBaseline).toEqual({});
    expect(mockedInvoke).toHaveBeenLastCalledWith("list_variant_sets", { stageId: 8 });

    listCall.resolve(adoptedInventory);
    await flushAsync();
    expect(stageState.variantInventory).toEqual(adoptedInventory);
    expect(stageState.variantBaseline).toEqual({ "/B": { size: "M" } });
  });

  it("clears the previous stage's inventory as soon as a new load starts", async () => {
    mockedInvoke
      .mockResolvedValueOnce(info)
      .mockResolvedValueOnce([
        { path: "/A", sets: [{ name: "color", authored_selection: "blue", options: ["blue"] }] },
      ]);
    await stageState.loadStage("/a.usda");
    await flushAsync();

    const nextOpen = deferred<never>();
    mockedInvoke.mockReturnValueOnce(nextOpen.promise);
    const loading = stageState.loadStage("/b.usda");

    expect(stageState.variantInventory).toEqual([]);
    expect(stageState.variantBaseline).toEqual({});

    mockedInvoke.mockResolvedValueOnce([]);
    nextOpen.resolve(info as never);
    await loading;
    await flushAsync();
  });

  it("shares an in-flight inventory refresh and re-runs it when triggered meanwhile", async () => {
    const first = deferred<PrimVariantSets[]>();
    mockedInvoke.mockResolvedValueOnce(info);
    mockedInvoke.mockReturnValueOnce(first.promise);
    await stageState.loadStage("/a.usda");

    const secondInventory: PrimVariantSets[] = [
      { path: "/A", sets: [{ name: "color", authored_selection: "red", options: ["blue", "red"] }] },
    ];
    mockedInvoke.mockResolvedValueOnce(secondInventory);
    const again = stageState.refreshVariantInventory();
    first.resolve([]);
    await again;
    await flushAsync();

    expect(mockedInvoke.mock.calls.filter(([cmd]) => cmd === "list_variant_sets")).toHaveLength(2);
    expect(stageState.variantInventory).toEqual(secondInventory);
  });

  it("setVariantSelectionAt authors an explicit path and surfaces backend errors", async () => {
    stageState.activeStageId = 7;
    mockedInvoke.mockResolvedValueOnce(undefined);

    const error = await stageState.setVariantSelectionAt("/B", "color", "red");

    expect(error).toBeNull();
    expect(mockedInvoke).toHaveBeenCalledWith("set_variant_selection", {
      stageId: 7,
      path: "/B",
      variantSet: "color",
      selection: "red",
    });

    mockedInvoke.mockRejectedValueOnce("prim not found: /B");
    expect(await stageState.setVariantSelectionAt("/B", "color", null)).toBe("prim not found: /B");

    mockedInvoke.mockResolvedValueOnce(undefined);
    expect(await stageState.setVariantSelectionAt("/B", "color", null)).toBeNull();
    expect(mockedInvoke).toHaveBeenLastCalledWith("set_variant_selection", {
      stageId: 7,
      path: "/B",
      variantSet: "color",
      selection: null,
    });
  });

  it("refreshAfterEdit refreshes the variant inventory", async () => {
    const initial: PrimVariantSets[] = [
      { path: "/A", sets: [{ name: "color", authored_selection: "blue", options: ["blue", "red"] }] },
    ];
    mockedInvoke.mockResolvedValueOnce(info).mockResolvedValueOnce(initial);
    await stageState.loadStage("/a.usda");
    await flushAsync();
    mockedInvoke.mockClear();

    const edited: PrimVariantSets[] = [
      { path: "/A", sets: [{ name: "color", authored_selection: "red", options: ["blue", "red"] }] },
    ];
    mockedInvoke.mockResolvedValueOnce(edited);
    await stageState.refreshAfterEdit();
    await flushAsync();

    expect(mockedInvoke).toHaveBeenCalledWith("list_variant_sets", { stageId: 7 });
    expect(stageState.variantInventory).toEqual(edited);
    expect(stageState.hasVariantOverrides()).toBe(true);
  });

  it("isVariantPrimOverridden checks one prim and skips missing baselines", async () => {
    const baselineInventory: PrimVariantSets[] = [
      { path: "/A", sets: [{ name: "color", authored_selection: "blue", options: ["blue", "red"] }] },
    ];
    mockedInvoke.mockResolvedValueOnce(info).mockResolvedValueOnce(baselineInventory);
    await stageState.loadStage("/a.usda");
    await flushAsync();

    expect(stageState.isVariantPrimOverridden("/A")).toBe(false);
    expect(stageState.isVariantPrimOverridden("/missing")).toBe(false);

    stageState.variantInventory = [
      { path: "/A", sets: [{ name: "color", authored_selection: "red", options: ["blue", "red"] }] },
      { path: "/New", sets: [{ name: "kind", authored_selection: "b", options: ["a", "b"] }] },
    ];
    expect(stageState.isVariantPrimOverridden("/A")).toBe(true);
    expect(stageState.isVariantPrimOverridden("/New")).toBe(false);
  });

  it("resetVariantPrim authors only changed sets back to baseline and refreshes", async () => {
    const inventory: PrimVariantSets[] = [
      {
        path: "/root/child",
        sets: [
          { name: "color", authored_selection: "blue", options: ["blue", "red"] },
          { name: "size", authored_selection: "S", options: ["S", "M"] },
        ],
      },
    ];
    mockedInvoke.mockResolvedValueOnce(info).mockResolvedValueOnce(inventory);
    await stageState.loadStage("/a.usda");
    await flushAsync();

    const changed: PrimVariantSets[] = [
      {
        path: "/root/child",
        sets: [
          { name: "color", authored_selection: "red", options: ["blue", "red"] },
          { name: "size", authored_selection: "S", options: ["S", "M"] },
          { name: "late", authored_selection: "x", options: ["x", "y"] },
        ],
      },
    ];
    stageState.variantInventory = changed;
    const refreshed: PrimVariantSets[] = [
      {
        path: "/root/child",
        sets: [
          { name: "color", authored_selection: "blue", options: ["blue", "red"] },
          { name: "size", authored_selection: "S", options: ["S", "M"] },
        ],
      },
    ];
    mockedInvoke.mockClear();
    mockedInvoke.mockResolvedValueOnce(undefined).mockResolvedValueOnce(refreshed);

    expect(await stageState.resetVariantPrim("/root/child")).toBeNull();

    expect(mockedInvoke.mock.calls[0]).toEqual([
      "set_variant_selection",
      { stageId: 7, path: "/root/child", variantSet: "color", selection: "blue" },
    ]);
    expect(mockedInvoke.mock.calls.filter(([cmd]) => cmd === "set_variant_selection")).toHaveLength(1);
    expect(mockedInvoke).toHaveBeenLastCalledWith("list_variant_sets", { stageId: 7 });
    expect(stageState.variantBaseline).toEqual({ "/root/child": { color: "blue", size: "S" } });
    expect(stageState.isVariantPrimOverridden("/root/child")).toBe(false);
  });

  it("resetVariantPrim is a no-op for clean or unknown prims", async () => {
    mockedInvoke
      .mockResolvedValueOnce(info)
      .mockResolvedValueOnce([
        { path: "/A", sets: [{ name: "color", authored_selection: "blue", options: ["blue"] }] },
      ]);
    await stageState.loadStage("/a.usda");
    await flushAsync();
    mockedInvoke.mockClear();

    expect(await stageState.resetVariantPrim("/A")).toBeNull();
    expect(await stageState.resetVariantPrim("/missing")).toBeNull();
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("resetAllVariants resets every overridden set, returns the first error and refreshes", async () => {
    const baselineInventory: PrimVariantSets[] = [
      {
        path: "/A",
        sets: [
          { name: "color", authored_selection: "blue", options: ["blue", "red"] },
          { name: "size", authored_selection: "S", options: ["S", "M"] },
        ],
      },
      { path: "/B", sets: [{ name: "kind", authored_selection: "b", options: ["a", "b"] }] },
    ];
    mockedInvoke.mockResolvedValueOnce(info).mockResolvedValueOnce(baselineInventory);
    await stageState.loadStage("/a.usda");
    await flushAsync();

    stageState.variantInventory = [
      {
        path: "/A",
        sets: [
          { name: "color", authored_selection: "red", options: ["blue", "red"] },
          { name: "size", authored_selection: "S", options: ["S", "M"] },
        ],
      },
      { path: "/B", sets: [{ name: "kind", authored_selection: "a", options: ["a", "b"] }] },
    ];
    mockedInvoke.mockClear();
    mockedInvoke
      .mockRejectedValueOnce("first failure")
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(baselineInventory);

    expect(await stageState.resetAllVariants()).toBe("first failure");

    expect(mockedInvoke.mock.calls.filter(([cmd]) => cmd === "set_variant_selection")).toEqual([
      ["set_variant_selection", { stageId: 7, path: "/A", variantSet: "color", selection: "blue" }],
      ["set_variant_selection", { stageId: 7, path: "/B", variantSet: "kind", selection: "b" }],
    ]);
    expect(mockedInvoke).toHaveBeenLastCalledWith("list_variant_sets", { stageId: 7 });
    expect(stageState.variantBaseline).toEqual({
      "/A": { color: "blue", size: "S" },
      "/B": { kind: "b" },
    });
  });

  it("resetAllVariants stops and keeps the captured stage when the stage switches mid-reset", async () => {
    mockedInvoke.mockResolvedValueOnce(info).mockResolvedValueOnce([]);
    await stageState.loadStage("/a.usda");
    await flushAsync();

    stageState.variantInventory = [
      { path: "/A", sets: [{ name: "color", authored_selection: "red", options: ["blue", "red"] }] },
      { path: "/B", sets: [{ name: "kind", authored_selection: "a", options: ["a", "b"] }] },
    ];
    stageState.variantBaseline = { "/A": { color: "blue" }, "/B": { kind: "b" } };
    mockedInvoke.mockClear();

    const first = deferred<undefined>();
    mockedInvoke
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce([]);

    const p = stageState.resetAllVariants();
    try {
      stageState.activeStageId = 8;
      first.resolve(undefined);
      const err = await p;

      expect(err).toBeNull();
      expect(mockedInvoke.mock.calls.filter(([cmd]) => cmd === "set_variant_selection")).toEqual([
        ["set_variant_selection", { stageId: 7, path: "/A", variantSet: "color", selection: "blue" }],
      ]);
    } finally {
      stageState.activeStageId = 7;
    }
  });
});

describe("stageState setAttributeValues", () => {
  const writes = [{ name: "xformOp:translate", value: { type: "vec3d", data: [1, 2, 3] }, time: null }];

  it("forwards explicit clearNames and returns null on success", async () => {
    mockedInvoke.mockResolvedValueOnce(undefined);

    const error = await stageState.setAttributeValues(writes, "/p", 4, ["xformOp:scale"]);

    expect(error).toBeNull();
    expect(mockedInvoke).toHaveBeenLastCalledWith("set_attribute_values", {
      stageId: 4,
      path: "/p",
      writes,
      clearNames: ["xformOp:scale"],
    });
  });

  it("defaults clearNames to an empty array", async () => {
    mockedInvoke.mockResolvedValueOnce(undefined);

    const error = await stageState.setAttributeValues(writes, "/p", 4);

    expect(error).toBeNull();
    expect(mockedInvoke).toHaveBeenLastCalledWith("set_attribute_values", {
      stageId: 4,
      path: "/p",
      writes,
      clearNames: [],
    });
  });

  it("returns the backend error string on rejection", async () => {
    mockedInvoke.mockRejectedValueOnce("clear failed");

    expect(await stageState.setAttributeValues(writes, "/p", 4, ["xformOp:scale"])).toBe("clear failed");
  });
});

describe("multi-selection state", () => {
  beforeEach(() => {
    stageState.deselectPrim();
  });

  it("selectPrim sets the single-path selection and deselectPrim clears it", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    mockedInvoke.mockResolvedValueOnce(details);

    await stageState.selectPrim("/A");
    expect(stageState.selectedPath).toBe("/A");
    expect(stageState.selectedPaths).toEqual(["/A"]);

    stageState.deselectPrim();
    expect(stageState.selectedPath).toBeNull();
    expect(stageState.selectedPaths).toEqual([]);
  });

  it("bumps the hierarchy scroll tick on a new selection but not on a same-path refresh", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    mockedInvoke.mockResolvedValueOnce(details);
    await stageState.selectPrim("/A");
    const tick = stageState.selectionScrollTick;
    expect(tick).toBeGreaterThan(0);
    expect(stageState.selectionScrollPath).toBe("/A");

    mockedInvoke.mockResolvedValueOnce(details);
    await stageState.selectPrim("/A", true);
    expect(stageState.selectionScrollTick).toBe(tick);

    mockedInvoke.mockResolvedValueOnce(details);
    await stageState.selectPrim("/B");
    expect(stageState.selectionScrollTick).toBe(tick + 1);
    expect(stageState.selectionScrollPath).toBe("/B");
  });

  it("selectMultiplePaths keeps the full set after the primary details land", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    mockedInvoke.mockResolvedValueOnce(details);

    await stageState.selectMultiplePaths(["/A", "/B"], "/B");

    expect(stageState.selectedPath).toBe("/B");
    expect(stageState.selectedPaths).toEqual(["/A", "/B"]);
    expect(mockedInvoke).toHaveBeenLastCalledWith("get_prim_details", {
      stageId: 7,
      path: "/B",
      time: renderState.time,
    });
  });

  it("selectMultiplePaths clears when the primary is missing from the set", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    mockedInvoke.mockResolvedValueOnce(details);
    await stageState.selectMultiplePaths(["/A", "/B"], "/B");

    await stageState.selectMultiplePaths(["/A"], "/B");

    expect(stageState.selectedPath).toBeNull();
    expect(stageState.selectedPaths).toEqual([]);
  });

  it("toggleSelectPrim removes a path and clears the selection when it was the last", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    mockedInvoke.mockResolvedValueOnce(details);
    await stageState.selectPrim("/A");

    await stageState.toggleSelectPrim("/A");

    expect(stageState.selectedPaths).toEqual([]);
    expect(stageState.selectedPath).toBeNull();
  });

  it("toggleSelectPrim adds a path and makes it the primary", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    mockedInvoke.mockResolvedValueOnce(details);
    await stageState.selectPrim("/A");
    mockedInvoke.mockResolvedValueOnce(details);

    await stageState.toggleSelectPrim("/B");

    expect(stageState.selectedPath).toBe("/B");
    expect(stageState.selectedPaths).toEqual(["/A", "/B"]);
  });

  it("setAttributeValuesBatch forwards the batch and returns the backend error string", async () => {
    mockedInvoke.mockResolvedValueOnce(info);
    await stageState.loadStage("/a.usda");
    mockedInvoke.mockResolvedValue(undefined);
    const batch = [
      {
        path: "/A",
        writes: [{ name: "xformOp:translate", value: { type: "double3", data: [1, 2, 3] }, time: null }],
        clear_names: [],
      },
      {
        path: "/B",
        writes: [{ name: "xformOp:translate", value: { type: "double3", data: [4, 5, 6] }, time: null }],
        clear_names: [],
      },
    ];

    expect(await stageState.setAttributeValuesBatch(batch)).toBeNull();
    expect(mockedInvoke).toHaveBeenLastCalledWith("set_attribute_values_batch", {
      stageId: 7,
      items: batch,
    });

    mockedInvoke.mockRejectedValueOnce("batch refused");
    expect(await stageState.setAttributeValuesBatch(batch, 9)).toBe("batch refused");
    expect(mockedInvoke).toHaveBeenLastCalledWith("set_attribute_values_batch", {
      stageId: 9,
      items: batch,
    });
  });

  it("refreshAfterEdit keeps a multi selection intact around the primary refresh", async () => {
    mockedInvoke
      .mockResolvedValueOnce(info)
      .mockResolvedValueOnce([]) // load-time inventory refresh
      .mockResolvedValueOnce([]) // ensureTree
      .mockResolvedValueOnce(details); // selectPrim("/B")
    await stageState.loadStage("/a.usda");
    await stageState.ensureTree();
    await stageState.selectMultiplePaths(["/A", "/B"], "/B");
    expect(stageState.selectedPaths).toEqual(["/A", "/B"]);

    mockedInvoke
      .mockResolvedValueOnce([]) // get_stage_tree
      .mockResolvedValueOnce(details) // get_prim_details
      .mockResolvedValueOnce([]); // list_variant_sets
    await stageState.refreshAfterEdit();

    expect(stageState.selectedPath).toBe("/B");
    expect(stageState.selectedPaths).toEqual(["/A", "/B"]);
  });

  it("refreshSelectedDetails keeps a multi selection intact around the primary refresh", async () => {
    mockedInvoke
      .mockResolvedValueOnce(info)
      .mockResolvedValueOnce([]) // load-time inventory refresh
      .mockResolvedValueOnce(details); // selectMultiplePaths -> selectPrim("/B")
    await stageState.loadStage("/a.usda");
    await stageState.selectMultiplePaths(["/A", "/B"], "/B");

    const fresh = { path: "/B", marker: "fresh" } as never;
    mockedInvoke.mockResolvedValueOnce(fresh);
    await stageState.refreshSelectedDetails();

    expect(stageState.selectedPath).toBe("/B");
    expect(stageState.selectedPaths).toEqual(["/A", "/B"]);
    expect(stageState.details).toEqual(fresh);
    expect(mockedInvoke).toHaveBeenLastCalledWith("get_prim_details", {
      stageId: 7,
      path: "/B",
      time: renderState.time,
    });
  });

  it("explicit selectPrim still collapses a multi selection to the clicked prim", async () => {
    mockedInvoke
      .mockResolvedValueOnce(info)
      .mockResolvedValueOnce([]) // load-time inventory refresh
      .mockResolvedValueOnce(details); // selectMultiplePaths -> selectPrim("/B")
    await stageState.loadStage("/a.usda");
    await stageState.selectMultiplePaths(["/A", "/B"], "/B");
    mockedInvoke.mockResolvedValueOnce(details);

    await stageState.selectPrim("/A");

    expect(stageState.selectedPath).toBe("/A");
    expect(stageState.selectedPaths).toEqual(["/A"]);
  });
});

describe("multi-selection during in-flight details", () => {
  let savedStatus: typeof stageState.status;
  let savedStageId: number;
  let savedSelectedPath: string | null;
  let savedSelectedPaths: string[];
  let savedDetails: typeof stageState.details;
  const resolvers = new Map<string, (value: unknown) => void>();

  beforeEach(() => {
    savedStatus = stageState.status;
    savedStageId = stageState.activeStageId;
    savedSelectedPath = stageState.selectedPath;
    savedSelectedPaths = [...stageState.selectedPaths];
    savedDetails = stageState.details;
    resolvers.clear();
    stageState.status = "ready";
    stageState.activeStageId = 7;
    stageState.selectedPath = "/Scene/A";
    stageState.selectedPaths = ["/Scene/A"];
    mockedInvoke.mockImplementation(((cmd: string, args?: { path?: string }) => {
      if (cmd === "get_prim_details" && args?.path) {
        return new Promise((resolve) => {
          resolvers.set(args.path as string, resolve);
        });
      }
      return Promise.resolve(null);
    }) as never);
  });

  afterEach(async () => {
    for (const [path, resolve] of resolvers) resolve({ path } as never);
    await flushAsync();
    mockedInvoke.mockReset();
    stageState.status = savedStatus;
    stageState.activeStageId = savedStageId;
    stageState.selectedPath = savedSelectedPath;
    stageState.selectedPaths = savedSelectedPaths;
    stageState.details = savedDetails;
  });

  it("keeps the full selectedPaths set synchronously while details are pending", async () => {
    const pending = stageState.toggleSelectPrim("/Scene/B");

    expect(stageState.selectedPath).toBe("/Scene/B");
    expect(stageState.selectedPaths).toHaveLength(2);
    expect(stageState.selectedPaths).toContain("/Scene/A");
    expect(stageState.selectedPaths).toContain("/Scene/B");

    resolvers.get("/Scene/B")!({ path: "/Scene/B" } as never);
    await pending;
    expect(stageState.selectedPaths).toHaveLength(2);
  });

  it("keeps every path across overlapping toggles while details are pending", async () => {
    const first = stageState.toggleSelectPrim("/Scene/B");
    const second = stageState.toggleSelectPrim("/Scene/C");

    expect(stageState.selectedPath).toBe("/Scene/C");
    resolvers.get("/Scene/B")?.({ path: "/Scene/B" } as never);
    resolvers.get("/Scene/C")?.({ path: "/Scene/C" } as never);
    await Promise.all([first, second]);

    expect(stageState.selectedPath).toBe("/Scene/C");
    expect(stageState.selectedPaths).toHaveLength(3);
    expect(stageState.selectedPaths).toContain("/Scene/A");
    expect(stageState.selectedPaths).toContain("/Scene/B");
    expect(stageState.selectedPaths).toContain("/Scene/C");
  });
});
