import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  convertFileSrc: vi.fn((p: string) => p),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: vi.fn() }));

import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { assetUrl } from "./assets.js";
import * as commands from "./commands.js";
import * as events from "./events.js";

const mockedInvoke = vi.mocked(invoke);
const mockedListen = vi.mocked(listen);
const mockedConvert = vi.mocked(convertFileSrc);
const mockedWebview = vi.mocked(getCurrentWebview);

beforeEach(() => {
  mockedInvoke.mockReset();
  mockedInvoke.mockResolvedValue(undefined);
  mockedListen.mockReset();
  mockedConvert.mockReset();
  mockedConvert.mockImplementation((p: string) => p);
  mockedWebview.mockReset();
});

describe("commands", () => {
  const zeroArg: Array<[string, () => Promise<unknown>]> = [
    ["app_build_info", commands.appBuildInfo],
    ["compat_status", commands.compatStatus],
    ["frontend_ready", commands.frontendReady],
    ["get_launch_options", commands.getLaunchOptions],
    ["get_omniverse_url", commands.getOmniverseUrl],
    ["get_update_auto_check", commands.getUpdateAutoCheck],
    ["gpu_status", commands.gpuStatus],
    ["is_self_update_supported", commands.isSelfUpdateSupported],
    ["list_stages", commands.listStages],
    ["save_window_state", commands.saveWindowState],
    ["show_main_window", commands.showMainWindow],
    ["trigger_open_usd_dialog", commands.triggerOpenUsdDialog],
  ];

  it.each(zeroArg)("%s omits the argument object", async (cmd, call) => {
    await call();
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    expect(mockedInvoke.mock.calls[0]).toEqual([cmd]);
  });

  it("forwards get_geometry_data with exact keys", async () => {
    await commands.getGeometryData(3, "/World/Box", null);
    expect(mockedInvoke.mock.calls[0]).toEqual([
      "get_geometry_data",
      { stageId: 3, path: "/World/Box", time: null },
    ]);
  });

  it("forwards set_prim_texture with texturePath", async () => {
    await commands.setPrimTexture(2, "/World/Box", "/tex/a.png");
    expect(mockedInvoke.mock.calls[0]).toEqual([
      "set_prim_texture",
      { stageId: 2, path: "/World/Box", texturePath: "/tex/a.png" },
    ]);
  });

  it("forwards get_mtlx_document with filePath", async () => {
    await commands.getMtlxDocument(4, "materials/a.mtlx");
    expect(mockedInvoke.mock.calls[0]).toEqual([
      "get_mtlx_document",
      { stageId: 4, filePath: "materials/a.mtlx" },
    ]);
  });

  it("forwards suggest_dir_entries with prefix", async () => {
    await commands.suggestDirEntries("/home/user/");
    expect(mockedInvoke.mock.calls[0]).toEqual(["suggest_dir_entries", { prefix: "/home/user/" }]);
  });

  it("forwards open_usd_path and open_usd_file_path with path", async () => {
    await commands.openUsdPath("/a.usd");
    await commands.openUsdFilePath("/b.usd");
    expect(mockedInvoke.mock.calls[0]).toEqual(["open_usd_path", { path: "/a.usd" }]);
    expect(mockedInvoke.mock.calls[1]).toEqual(["open_usd_file_path", { path: "/b.usd" }]);
  });

  it("forwards save_export_file bytes and encoded path header", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const path = "C:/données/scene export.png";
    await commands.saveExportFile(path, bytes);
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    expect(mockedInvoke.mock.calls[0][0]).toBe("save_export_file");
    expect(mockedInvoke.mock.calls[0][1]).toBe(bytes);
    expect(mockedInvoke.mock.calls[0][2]).toEqual({
      headers: { "x-usdbee-path": encodeURIComponent(path) },
    });
    expect(mockedInvoke.mock.calls[0]).toHaveLength(3);
  });

  it("forwards video_encode_frame bytes and session header", async () => {
    const jpeg = new Uint8Array([9, 8, 7]);
    await commands.videoEncodeFrame(jpeg, 7);
    expect(mockedInvoke.mock.calls[0][0]).toBe("video_encode_frame");
    expect(mockedInvoke.mock.calls[0][1]).toBe(jpeg);
    expect(mockedInvoke.mock.calls[0][2]).toEqual({ headers: { "x-usdbee-session": "7" } });
    expect(mockedInvoke.mock.calls[0]).toHaveLength(3);
  });

  it("forwards video_encode_audio with optional audio config header", async () => {
    const audio = new Uint8Array([4, 5]);
    await commands.videoEncodeAudio(audio, 9, "48000/2/192000");
    await commands.videoEncodeAudio(audio, 9);
    expect(mockedInvoke.mock.calls[0][0]).toBe("video_encode_audio");
    expect(mockedInvoke.mock.calls[0][1]).toBe(audio);
    expect(mockedInvoke.mock.calls[0][2]).toEqual({
      headers: { "x-usdbee-session": "9", "x-usdbee-audio": "48000/2/192000" },
    });
    expect(mockedInvoke.mock.calls[1][2]).toEqual({ headers: { "x-usdbee-session": "9" } });
  });

  it("forwards video_encode_finish with empty body and all headers", async () => {
    const path = "C:/sortie/clip é.mp4";
    await commands.videoEncodeFinish(5, path, true);
    await commands.videoEncodeFinish(5, path, false);
    expect(mockedInvoke.mock.calls[0][0]).toBe("video_encode_finish");
    expect(mockedInvoke.mock.calls[0][1]).toEqual({});
    expect(Object.keys(mockedInvoke.mock.calls[0][1] as object)).toHaveLength(0);
    expect(mockedInvoke.mock.calls[0][2]).toEqual({
      headers: {
        "x-usdbee-session": "5",
        "x-usdbee-path": encodeURIComponent(path),
        "x-usdbee-loop": "1",
      },
    });
    expect(mockedInvoke.mock.calls[1][2]).toEqual({
      headers: {
        "x-usdbee-session": "5",
        "x-usdbee-path": encodeURIComponent(path),
        "x-usdbee-loop": "0",
      },
    });
  });

  it("forwards video_encode_abort with empty body and session header", async () => {
    await commands.videoEncodeAbort(11);
    expect(mockedInvoke.mock.calls[0][0]).toBe("video_encode_abort");
    expect(mockedInvoke.mock.calls[0][1]).toEqual({});
    expect(mockedInvoke.mock.calls[0][2]).toEqual({ headers: { "x-usdbee-session": "11" } });
  });

  it.each([
    ["get_geometry_data", (): Promise<ArrayBuffer> => commands.getGeometryData(1, "/p", 0)],
    ["get_exr_texture", (): Promise<ArrayBuffer> => commands.getExrTexture("/t.exr", 2048)],
    ["get_material_batch", (): Promise<ArrayBuffer> => commands.getMaterialBatch(1, ["/p"])],
  ])("returns the same ArrayBuffer instance from %s", async (cmd, call) => {
    const buffer = new ArrayBuffer(16);
    mockedInvoke.mockResolvedValueOnce(buffer);
    const got = await call();
    expect(got).toBe(buffer);
    expect(mockedInvoke.mock.calls[0][0]).toBe(cmd);
  });

  it("passes rejection values through unchanged", async () => {
    mockedInvoke.mockRejectedValueOnce("open in flight message");
    await expect(commands.openUsdPath("/a.usd")).rejects.toBe("open in flight message");
  });
});

describe("events", () => {
  const eventWrappers: Array<[string, (handler: (event: { payload: unknown }) => void) => Promise<unknown>]> =
    [
      ["usd-load-start", events.onUsdLoadStart],
      ["usd-load-progress", events.onUsdLoadProgress],
      ["usd-scene-loaded", events.onUsdSceneLoaded],
      ["usd-stage-opened", events.onUsdStageOpened],
      ["usd-load-error", events.onUsdLoadError],
      ["usd-load-refused", events.onUsdLoadRefused],
      ["usd-stage-changed", events.onUsdStageChanged],
      ["open-about", events.onOpenAbout],
      ["open-save-dialog", events.onOpenSaveDialog],
      ["open-export-modal", events.onOpenExportModal],
    ];

  it.each(eventWrappers)("%s passes the exact handler and returns the listen promise", async (name, call) => {
    const unlisten = () => {};
    const promise = Promise.resolve(unlisten);
    mockedListen.mockReturnValueOnce(promise);
    const handler = vi.fn();
    const got = call(handler);
    expect(mockedListen).toHaveBeenCalledTimes(1);
    expect(mockedListen.mock.calls[0][0]).toBe(name);
    expect(mockedListen.mock.calls[0][1]).toBe(handler);
    expect(got).toBe(promise);
    await expect(got).resolves.toBe(unlisten);
  });

  it("listenDragDrop forwards the exact handler and returns the webview promise", async () => {
    const unlisten = () => {};
    const promise = Promise.resolve(unlisten);
    const onDragDropEvent = vi.fn((_handler: unknown) => promise);
    mockedWebview.mockReturnValueOnce({
      onDragDropEvent,
    } as unknown as ReturnType<typeof getCurrentWebview>);
    const handler = vi.fn();
    const got = events.listenDragDrop(handler);
    expect(mockedWebview).toHaveBeenCalledTimes(1);
    expect(onDragDropEvent).toHaveBeenCalledTimes(1);
    expect(onDragDropEvent.mock.calls[0][0]).toBe(handler);
    expect(got).toBe(promise);
    await expect(got).resolves.toBe(unlisten);
  });
});

describe("assets", () => {
  it("assetUrl delegates to convertFileSrc with one argument", () => {
    mockedConvert.mockReturnValueOnce("asset://localhost/x.png");
    expect(assetUrl("/x.png")).toBe("asset://localhost/x.png");
    expect(mockedConvert).toHaveBeenCalledTimes(1);
    expect(mockedConvert.mock.calls[0]).toEqual(["/x.png"]);
  });
});

describe("setAttributeValues", () => {
  it("defaults clearNames to an empty array", async () => {
    const writes = [{ name: "xformOp:translate", value: { type: "vec3d", data: [1, 2, 3] }, time: null }];

    await commands.setAttributeValues(3, "/p", writes);

    expect(mockedInvoke).toHaveBeenLastCalledWith("set_attribute_values", {
      stageId: 3,
      path: "/p",
      writes,
      clearNames: [],
    });
  });

  it("forwards explicit clearNames as a top-level camelCase key", async () => {
    const writes = [{ name: "xformOpOrder", value: { type: "token_array", data: [] }, time: null }];

    await commands.setAttributeValues(3, "/p", writes, ["xformOp:translate"]);

    expect(mockedInvoke).toHaveBeenLastCalledWith("set_attribute_values", {
      stageId: 3,
      path: "/p",
      writes,
      clearNames: ["xformOp:translate"],
    });
  });
});

describe("setAttributeValuesBatch", () => {
  it("forwards the whole per-prim batch as one invoke", async () => {
    const items = [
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

    await commands.setAttributeValuesBatch(2, items);

    expect(mockedInvoke).toHaveBeenLastCalledWith("set_attribute_values_batch", {
      stageId: 2,
      items,
    });
  });

  it("passes a rejection through unchanged", async () => {
    mockedInvoke.mockRejectedValueOnce("multi-prim batch requires a local edit target");
    await expect(commands.setAttributeValuesBatch(2, [])).rejects.toBe(
      "multi-prim batch requires a local edit target",
    );
  });
});
