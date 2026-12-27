// Canvas-read discipline: the drawing buffer is not preserved, so every
// capture must be preceded by a render in the same JS task or the capture
// reads a cleared buffer. Stills read a data URL; video frames are copied into
// a 2D canvas and JPEG-encoded asynchronously.

// @vitest-environment happy-dom
import * as THREE from "three";
import { beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: unknown; options: unknown }>,
  savePath: "/tmp/out.mp4" as string | null,
  failOn: null as string | null,
  nextSession: 1,
  onInvoke: null as ((cmd: string) => void) | null,
}));

const poseHooks = vi.hoisted(() => ({
  primeExportPoseBatch: vi.fn(),
  clearExportPoseBuffer: vi.fn(),
  currentExportPoseEpoch: vi.fn(() => 1),
}));

const audioExport = vi.hoisted(() => ({
  mixdown: vi.fn(),
  renderState: { audioSources: [] as unknown[], hasAudio: false, timeCodes: [] as number[] },
  stageState: {
    stageInfo: null as {
      start_time_code: number;
      end_time_code: number;
      time_codes_per_second: number;
    } | null,
  },
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: vi.fn(async () => tauri.savePath),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args?: unknown, options?: unknown) => {
    tauri.calls.push({ cmd, args, options });
    tauri.onInvoke?.(cmd);
    if (tauri.failOn === cmd) throw new Error(`${cmd} failed`);
    if (cmd === "video_encode_start") return tauri.nextSession++;
    if (cmd === "video_encode_finish") return 1;
    return undefined;
  }),
  convertFileSrc: (path: string) => `asset://${path}`,
}));
vi.mock("#lib/audio/exportMixdown.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/audio/exportMixdown.js")>();
  return { ...actual, mixdownExportAudio: audioExport.mixdown };
});
vi.mock("#lib/render/renderState.svelte.js", () => ({
  renderState: audioExport.renderState,
  primeExportPoseBatch: poseHooks.primeExportPoseBatch,
  clearExportPoseBuffer: poseHooks.clearExportPoseBuffer,
  currentExportPoseEpoch: poseHooks.currentExportPoseEpoch,
}));
vi.mock("#lib/stage/stageState.svelte.js", () => ({ stageState: audioExport.stageState }));

import { save } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { runExport, type ExportContext, type ExportPhase } from "./VideoExporter";
import { POSE_PREFETCH } from "#lib/render/posePrefetch.js";
import { notificationStore } from "#lib/notifications/notificationStore.svelte.js";

// happy-dom has no 2D context and no asynchronous JPEG encode: stand in for the
// copy (which is the canvas read) and hand back a tiny blob.
let captureLog: string[] = [];
const stillBlobReads: Array<{ type?: string; quality?: number }> = [];
Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
  configurable: true,
  value: () => ({ drawImage: () => captureLog.push("read") }),
});

// `log` is the read/write order across one export; a read without an
// immediately preceding render is the bug this pins.
function makeContext(log: string[]): ExportContext {
  captureLog = log;
  const renderer = {
    domElement: {
      style: {},
      width: 1,
      height: 1,
      toDataURL: () => {
        log.push("read");
        return "data:image/png;base64,AA==";
      },
      toBlob: (callback: BlobCallback, type?: string, quality?: number) => {
        log.push("read");
        stillBlobReads.push({ type, quality });
        callback(new Blob([new Uint8Array([1, 2, 3])]));
      },
    },
    shadowMap: { autoUpdate: false, needsUpdate: false },
    render: () => {
      log.push("render");
    },
    setSize: vi.fn(),
    getSize: (target: THREE.Vector2) => target.set(1, 1),
    getPixelRatio: () => 1,
    setPixelRatio: () => {},
    getClearAlpha: () => 1,
    getClearColor: (target: THREE.Color) => target,
    setClearAlpha: () => {},
    setClearColor: () => {},
  } as unknown as THREE.WebGLRenderer;

  return {
    renderer,
    scene: new THREE.Scene(),
    camera: new THREE.PerspectiveCamera(),
    animationDuration: 0,
    animationProgress: 0,
  };
}

const callbacks = {
  onProgress: () => {},
  onComplete: () => {},
  onError: (msg: string) => {
    throw new Error(msg);
  },
};

function expectEveryReadRendered(log: string[]) {
  expect(log.filter((entry) => entry === "read").length).toBeGreaterThan(0);
  log.forEach((entry, i) => {
    if (entry === "read") expect(log[i - 1]).toBe("render");
  });
}

beforeEach(() => {
  tauri.calls.length = 0;
  tauri.savePath = "/tmp/out.mp4";
  tauri.failOn = null;
  tauri.nextSession = 1;
  tauri.onInvoke = null;
  captureLog = [];
  stillBlobReads.length = 0;
  poseHooks.primeExportPoseBatch.mockReset();
  poseHooks.clearExportPoseBuffer.mockReset();
  poseHooks.currentExportPoseEpoch.mockReturnValue(1);
  vi.mocked(save).mockClear();
  audioExport.mixdown.mockReset();
  audioExport.renderState.audioSources = [];
  audioExport.renderState.hasAudio = false;
  audioExport.renderState.timeCodes = [];
  audioExport.stageState.stageInfo = null;
  notificationStore.clearAll();
});

describe("runExport canvas reads", () => {
  it("renders before the still-image read", async () => {
    const log: string[] = [];
    const context = makeContext(log);
    context.onBeforeFrame = async () => {
      log.push("before");
    };

    await runExport(
      context,
      { format: "png", resolution: { width: 2, height: 2 }, bgTransparent: true, timestamp: 0 },
      callbacks,
    );

    // The trailing entry is the restore's playhead reset, not a capture.
    expect(log.slice(0, 3)).toEqual(["before", "render", "read"]);
    expectEveryReadRendered(log);
  });

  it("renders before every video frame read", async () => {
    const log: string[] = [];

    await runExport(
      makeContext(log),
      {
        format: "mp4",
        resolution: { width: 2, height: 2 },
        mp4Crop: { start: 0, end: 0.05 },
      },
      callbacks,
    );

    expect(log).toEqual(["render", "read", "render", "read", "render"]);
  });

  it("draws one exported pixel per canvas pixel and restores the ratio", async () => {
    const log: string[] = [];
    const context = makeContext(log);
    const ratios: number[] = [];
    const renderer = context.renderer as unknown as {
      getPixelRatio: () => number;
      setPixelRatio: (ratio: number) => void;
    };
    renderer.getPixelRatio = () => 2;
    renderer.setPixelRatio = (ratio: number) => ratios.push(ratio);

    await runExport(
      context,
      { format: "mp4", resolution: { width: 2, height: 2 }, mp4Crop: { start: 0, end: 0.05 } },
      callbacks,
    );

    expect(ratios).toEqual([1, 2]);
  });

  it("restores the starting playhead and draws once after it", async () => {
    const log: string[] = [];
    const context = makeContext(log);
    context.animationProgress = 5;
    const treads: number[] = [];
    context.onBeforeFrame = (t: number) => {
      treads.push(t);
      log.push("before");
    };

    await runExport(
      context,
      { format: "mp4", resolution: { width: 2, height: 2 }, mp4Crop: { start: 0, end: 0.05 } },
      callbacks,
    );

    // Two captured frames, then the restore step and its redraw.
    expect(treads).toEqual([0, 1 / 30, 5]);
    expect(log.slice(-2)).toEqual(["before", "render"]);
    expect(log.filter((e) => e === "render")).toHaveLength(3);
  });

  it("restores the starting playhead on the error path too", async () => {
    const log: string[] = [];
    const context = makeContext(log);
    context.animationProgress = 5;
    const treads: number[] = [];
    context.onBeforeFrame = (t: number) => {
      treads.push(t);
    };
    (context.renderer.domElement as unknown as { toBlob: () => void }).toBlob = () => {
      throw new Error("capture failed");
    };
    const errors: string[] = [];

    await runExport(
      context,
      { format: "png", resolution: { width: 2, height: 2 }, timestamp: 1 },
      { ...callbacks, onError: (msg) => errors.push(msg) },
    );

    expect(errors).toHaveLength(1);
    expect(treads).toEqual([1, 5]);
    expect(log.filter((e) => e === "render")).toHaveLength(2);
  });
});

describe("still export raw ipc", () => {
  it("sends raw png bytes with the encoded path header", async () => {
    tauri.savePath = "/tmp/café 漢字.png";

    await runExport(
      makeContext([]),
      { format: "png", resolution: { width: 2, height: 2 }, timestamp: 0 },
      callbacks,
    );

    expect(tauri.calls.map((call) => call.cmd)).toEqual(["save_export_file"]);
    expect(tauri.calls[0].args).toBeInstanceOf(Uint8Array);
    expect(Array.from(tauri.calls[0].args as Uint8Array)).toEqual([1, 2, 3]);
    expect(Array.isArray(tauri.calls[0].args)).toBe(false);
    expect(stillBlobReads).toEqual([{ type: "image/png", quality: undefined }]);
    expect(tauri.calls[0].options).toEqual({
      headers: { "x-usdbee-path": encodeURIComponent("/tmp/café 漢字.png") },
    });
  });

  it("sends raw jpg bytes with the configured quality", async () => {
    tauri.savePath = "/tmp/out.jpg";

    await runExport(
      makeContext([]),
      { format: "jpg", quality: 0.8, resolution: { width: 2, height: 2 }, timestamp: 0 },
      callbacks,
    );

    expect(stillBlobReads).toEqual([{ type: "image/jpeg", quality: 0.8 }]);
    expect(Array.from(tauri.calls[0].args as Uint8Array)).toEqual([1, 2, 3]);
  });

  it("reports an error when the still blob is null", async () => {
    const context = makeContext([]);
    (context.renderer.domElement as unknown as { toBlob: (cb: BlobCallback) => void }).toBlob = (
      callback: BlobCallback,
    ) => callback(null);
    const errors: string[] = [];
    const completed = vi.fn();

    await runExport(
      context,
      { format: "png", resolution: { width: 2, height: 2 }, timestamp: 0 },
      { onProgress: () => {}, onComplete: completed, onError: (msg) => errors.push(msg) },
    );

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("encoding failed");
    expect(completed).not.toHaveBeenCalled();
    expect(tauri.calls).toEqual([]);
  });
});

describe("rust mp4 encoder", () => {
  it("streams raw jpeg frames and finishes on the save path", async () => {
    const errors: string[] = [];
    const completed = vi.fn();
    const stages: Array<[string, number]> = [];

    await runExport(
      makeContext([]),
      { format: "mp4", resolution: { width: 32, height: 16 }, mp4Crop: { start: 0, end: 0.05 } },
      {
        onProgress: (stage, percent) => stages.push([stage, percent]),
        onComplete: completed,
        onError: (msg) => errors.push(msg),
      },
    );

    expect(errors).toEqual([]);
    expect(completed).toHaveBeenCalledTimes(1);
    expect(tauri.calls.map((call) => call.cmd)).toEqual([
      "video_encode_start",
      "video_encode_frame",
      "video_encode_frame",
      "video_encode_finish",
    ]);

    expect(tauri.calls[0].args).toEqual({ width: 32, height: 16, fps: 30, quality: 0.5 });
    for (const call of tauri.calls.slice(1, 3)) {
      expect(call.args).toBeInstanceOf(Uint8Array);
      expect(Array.isArray(call.args)).toBe(false);
      expect(call.options).toEqual({ headers: { "x-usdbee-session": "1" } });
    }
    expect(tauri.calls[3].options).toEqual({
      headers: {
        "x-usdbee-session": "1",
        "x-usdbee-path": encodeURIComponent("/tmp/out.mp4"),
        "x-usdbee-loop": "0",
      },
    });
    expect(stages.map(([stage]) => stage)).toEqual(
      expect.arrayContaining(["Rendering Frames...", "Encoding MP4...", "Saving File..."]),
    );
    expect(stages[stages.length - 1]).toEqual(["Saving File...", 100]);
  });

  it("reports rendering up to 100 before the export phase", async () => {
    const events: Array<[string, number, ExportPhase | undefined]> = [];

    await runExport(
      makeContext([]),
      { format: "mp4", resolution: { width: 16, height: 16 }, mp4Crop: { start: 0, end: 0.05 } },
      {
        onProgress: (stage, percent, phase) => events.push([stage, percent, phase]),
        onComplete: () => {},
        onError: (msg) => {
          throw new Error(msg);
        },
      },
    );

    const render = events.filter(([, , phase]) => phase === "render");
    expect(render[0]).toEqual(["Preparing Video Engine...", 0, "render"]);
    expect(render.at(-1)).toEqual(["Rendering Frames...", 100, "render"]);
    const renderPercents = render.map(([, percent]) => percent);
    expect(renderPercents).toEqual([...renderPercents].sort((a, b) => a - b));
    expect(renderPercents.filter((percent) => percent > 50)).toContain(100);

    expect(events.filter(([, , phase]) => phase === "export")).toEqual([
      ["Encoding MP4...", 100, "export"],
      ["Saving File...", 100, "export"],
    ]);
  });

  it("rounds capture dimensions to 16 for render, scratch canvas and encoder", async () => {
    const context = makeContext([]);
    const aspectDuringExport: number[] = [];
    context.onBeforeFrame = () => {
      aspectDuringExport.push(context.camera.aspect);
    };
    const setSize = context.renderer.setSize as unknown as ReturnType<typeof vi.fn>;
    const canvases: HTMLCanvasElement[] = [];
    const createElement = document.createElement.bind(document);
    const spy = vi.spyOn(document, "createElement").mockImplementation(((name: string, options?: any) => {
      const element = createElement(name, options);
      if (name === "canvas") canvases.push(element as HTMLCanvasElement);
      return element;
    }) as typeof document.createElement);

    await runExport(
      context,
      {
        format: "mp4",
        resolution: { width: 1920, height: 1080 },
        mp4Crop: { start: 0, end: 0.04 },
      },
      callbacks,
    );
    spy.mockRestore();

    expect(tauri.calls[0].args).toEqual({ width: 1920, height: 1072, fps: 30, quality: 0.5 });
    expect(setSize).toHaveBeenCalledWith(1920, 1072, false);
    expect(canvases.some((canvas) => canvas.width === 1920 && canvas.height === 1072)).toBe(true);
    expect(aspectDuringExport[0]).toBeCloseTo(1920 / 1072, 5);
  });

  it("sends configured mp4 quality and loop metadata", async () => {
    await runExport(
      makeContext([]),
      {
        format: "mp4",
        quality: 0.8,
        loop: true,
        resolution: { width: 16, height: 16 },
        mp4Crop: { start: 0, end: 0.04 },
      },
      callbacks,
    );

    expect(tauri.calls[0].args).toEqual({ width: 16, height: 16, fps: 30, quality: 0.8 });
    const finish = tauri.calls.find((call) => call.cmd === "video_encode_finish")!;
    expect((finish.options as { headers: Record<string, string> }).headers["x-usdbee-loop"]).toBe("1");
  });

  it("percent encoded path round-trips", async () => {
    tauri.savePath = "/tmp/café 漢.mp4";

    await runExport(
      makeContext([]),
      { format: "mp4", resolution: { width: 16, height: 16 }, mp4Crop: { start: 0, end: 0.04 } },
      callbacks,
    );

    const finish = tauri.calls.find((call) => call.cmd === "video_encode_finish")!;
    expect((finish.options as { headers: Record<string, string> }).headers["x-usdbee-path"]).toBe(
      encodeURIComponent("/tmp/café 漢.mp4"),
    );
  });

  it("aborts the session when a frame fails", async () => {
    tauri.failOn = "video_encode_frame";
    const errors: string[] = [];
    const completed = vi.fn();

    await runExport(
      makeContext([]),
      { format: "mp4", resolution: { width: 16, height: 16 }, mp4Crop: { start: 0, end: 0.04 } },
      {
        onProgress: () => {},
        onComplete: completed,
        onError: (msg) => errors.push(msg),
      },
    );

    expect(tauri.calls.map((call) => call.cmd)).toEqual([
      "video_encode_start",
      "video_encode_frame",
      "video_encode_abort",
    ]);
    expect(tauri.calls[2].options).toEqual({ headers: { "x-usdbee-session": "1" } });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("video_encode_frame failed");
    expect(completed).not.toHaveBeenCalled();
  });

  it("does not start an encoder session when aborted during the save dialog", async () => {
    const abort = new AbortController();
    vi.mocked(save).mockImplementationOnce(async () => {
      abort.abort();
      return tauri.savePath;
    });
    const context = makeContext([]);
    context.signal = abort.signal;
    const errors: string[] = [];
    const completed = vi.fn();

    await runExport(
      context,
      { format: "mp4", resolution: { width: 16, height: 16 }, mp4Crop: { start: 0, end: 0.04 } },
      { onProgress: () => {}, onComplete: completed, onError: (msg) => errors.push(msg) },
    );

    expect(errors).toEqual([]);
    expect(tauri.calls).toEqual([]);
    expect(completed).not.toHaveBeenCalled();
  });

  it("does not complete when the modal closes and the save dialog returns null", async () => {
    const abort = new AbortController();
    tauri.savePath = null;
    vi.mocked(save).mockImplementationOnce(async () => {
      abort.abort();
      return tauri.savePath;
    });
    const context = makeContext([]);
    context.signal = abort.signal;
    const errors: string[] = [];
    const completed = vi.fn();

    await runExport(
      context,
      { format: "mp4", resolution: { width: 16, height: 16 }, mp4Crop: { start: 0, end: 0.04 } },
      { onProgress: () => {}, onComplete: completed, onError: (msg) => errors.push(msg) },
    );

    expect(errors).toEqual([]);
    expect(tauri.calls).toEqual([]);
    expect(completed).not.toHaveBeenCalled();
  });

  it("reports a frame failure that races an abort", async () => {
    const abort = new AbortController();
    tauri.failOn = "video_encode_frame";
    tauri.onInvoke = (cmd) => {
      if (cmd === "video_encode_frame") abort.abort();
    };
    const context = makeContext([]);
    context.signal = abort.signal;
    const errors: string[] = [];

    await runExport(
      context,
      { format: "mp4", resolution: { width: 16, height: 16 }, mp4Crop: { start: 0, end: 0.04 } },
      { onProgress: () => {}, onComplete: () => {}, onError: (msg) => errors.push(msg) },
    );

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("video_encode_frame failed");
    expect(tauri.calls.map((call) => call.cmd)).toEqual([
      "video_encode_start",
      "video_encode_frame",
      "video_encode_abort",
    ]);
  });

  it("aborts the session and stops the frame loop when the modal closes", async () => {
    const context = makeContext([]);
    const abort = new AbortController();
    context.signal = abort.signal;
    context.onBeforeFrame = (t) => {
      if (t > 0) abort.abort();
    };
    const errors: string[] = [];
    const completed = vi.fn();

    await runExport(
      context,
      { format: "mp4", resolution: { width: 16, height: 16 }, mp4Crop: { start: 0, end: 0.05 } },
      {
        onProgress: () => {},
        onComplete: completed,
        onError: (msg) => errors.push(msg),
      },
    );

    expect(tauri.calls.map((call) => call.cmd)).toEqual([
      "video_encode_start",
      "get_animated_pose_batch",
      "video_encode_frame",
      "video_encode_abort",
    ]);
    expect(errors).toEqual([]);
    expect(completed).not.toHaveBeenCalled();
  });
});

describe("export pose batching and pipelining", () => {
  it("primes poses in POSE_PREFETCH windows at the absolute time grid", async () => {
    audioExport.stageState.stageInfo = {
      start_time_code: 10,
      end_time_code: 110,
      time_codes_per_second: 24,
    };
    const context = makeContext([]);
    const treads: number[] = [];
    context.onBeforeFrame = (t) => {
      treads.push(t);
    };
    const totalFrames = POSE_PREFETCH + 3;

    await runExport(
      context,
      {
        format: "mp4",
        resolution: { width: 16, height: 16 },
        mp4Crop: { start: 0, end: totalFrames / 30 },
      },
      callbacks,
    );

    const batches = tauri.calls.filter((call) => call.cmd === "get_animated_pose_batch");
    expect(batches).toHaveLength(2);
    expect((batches[0].args as { times: number[] }).times).toEqual(
      Array.from({ length: POSE_PREFETCH }, (_, i) => 10 + i / 30),
    );
    // Last partial window stops at the export's final frame.
    expect((batches[1].args as { times: number[] }).times).toEqual([
      10 + 12 / 30,
      10 + 13 / 30,
      10 + 14 / 30,
    ]);
    expect(poseHooks.primeExportPoseBatch).toHaveBeenCalledTimes(2);
    expect(poseHooks.primeExportPoseBatch.mock.calls[0]?.[2]).toBe(1);
    expect(treads).toEqual([...Array.from({ length: totalFrames }, (_, i) => i / 30), 0]);
  });

  it("launches the next pose window before the current buffer runs out", async () => {
    const totalFrames = POSE_PREFETCH + 8;
    const context = makeContext([]);
    const events: string[] = [];
    context.onBeforeFrame = (t) => {
      events.push(`before:${t}`);
    };
    tauri.onInvoke = (cmd) => events.push(cmd);

    await runExport(
      context,
      {
        format: "mp4",
        resolution: { width: 16, height: 16 },
        mp4Crop: { start: 0, end: totalFrames / 30 },
      },
      callbacks,
    );

    const batchAt = events.reduce<number[]>(
      (indices, event, index) => (event === "get_animated_pose_batch" ? [...indices, index] : indices),
      [],
    );
    expect(batchAt).toHaveLength(2);
    const frame9 = events.indexOf(`before:${9 / 30}`);
    const frame10 = events.indexOf(`before:${10 / 30}`);
    expect(batchAt[1]!).toBeGreaterThan(frame9);
    expect(batchAt[1]!).toBeLessThan(frame10);
    const batches = tauri.calls.filter((call) => call.cmd === "get_animated_pose_batch");
    expect((batches[1].args as { times: number[] }).times).toEqual(
      Array.from({ length: 8 }, (_, i) => (12 + i) / 30),
    );
  });

  it("filters out-of-stage times from a pose window", async () => {
    audioExport.stageState.stageInfo = {
      start_time_code: 10,
      end_time_code: 10.15,
      time_codes_per_second: 24,
    };
    const context = makeContext([]);
    context.onBeforeFrame = () => {};
    const errors: string[] = [];
    const completed = vi.fn();

    await runExport(
      context,
      { format: "mp4", resolution: { width: 16, height: 16 }, mp4Crop: { start: 0, end: 0.5 } },
      { onProgress: () => {}, onComplete: completed, onError: (msg) => errors.push(msg) },
    );

    expect(errors).toEqual([]);
    expect(completed).toHaveBeenCalledTimes(1);
    const batches = tauri.calls.filter((call) => call.cmd === "get_animated_pose_batch");
    expect(batches).toHaveLength(1);
    expect((batches[0].args as { times: number[] }).times).toEqual(
      Array.from({ length: 5 }, (_, i) => 10 + i / 30),
    );
  });

  it("bounds pose windows by the authored key codes", async () => {
    audioExport.stageState.stageInfo = {
      start_time_code: 0,
      end_time_code: 100,
      time_codes_per_second: 24,
    };
    audioExport.renderState.timeCodes = [0, 1];
    const totalFrames = POSE_PREFETCH + 24;
    const context = makeContext([]);
    const steps: number[] = [];
    context.onBeforeFrame = (t) => {
      steps.push(t);
    };
    const errors: string[] = [];
    const completed = vi.fn();

    await runExport(
      context,
      {
        format: "mp4",
        resolution: { width: 16, height: 16 },
        mp4Crop: { start: 0, end: totalFrames / 30 },
      },
      { onProgress: () => {}, onComplete: completed, onError: (msg) => errors.push(msg) },
    );

    expect(errors).toEqual([]);
    expect(completed).toHaveBeenCalledTimes(1);
    const batches = tauri.calls.filter((call) => call.cmd === "get_animated_pose_batch");
    expect(batches.length).toBeGreaterThan(0);
    for (const batch of batches) {
      for (const time of (batch.args as { times: number[] }).times) {
        expect(time).toBeGreaterThanOrEqual(0);
        expect(time).toBeLessThanOrEqual(1);
      }
    }
    expect(steps.slice(0, totalFrames)).toHaveLength(totalFrames);
    expect(tauri.calls.some((call) => call.cmd === "video_encode_finish")).toBe(true);
  });

  it("stops waiting on a pending pose window when the modal closes", async () => {
    const abort = new AbortController();
    const invokeMock = vi.mocked(invoke);
    const original = invokeMock.getMockImplementation()!;
    let batchIssued = false;
    invokeMock.mockImplementation(async (cmd: string, args?: any, options?: any) => {
      if (cmd === "get_animated_pose_batch") {
        batchIssued = true;
        return new Promise(() => {});
      }
      return original(cmd, args, options);
    });

    try {
      const context = makeContext([]);
      context.signal = abort.signal;
      context.onBeforeFrame = () => {};
      const errors: string[] = [];
      const completed = vi.fn();

      const run = runExport(
        context,
        { format: "mp4", resolution: { width: 16, height: 16 }, mp4Crop: { start: 0, end: 0.05 } },
        { onProgress: () => {}, onComplete: completed, onError: (msg) => errors.push(msg) },
      );
      await vi.waitFor(() => expect(batchIssued).toBe(true));
      abort.abort();
      const outcome = await Promise.race([
        run.then(() => "settled"),
        new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 300)),
      ]);

      expect(outcome).toBe("settled");
      const cmds = tauri.calls.map((call) => call.cmd);
      expect(cmds).toContain("video_encode_abort");
      expect(cmds).not.toContain("video_encode_finish");
      expect(errors).toEqual([]);
      expect(completed).not.toHaveBeenCalled();
    } finally {
      invokeMock.mockImplementation(original);
    }
  });

  it("falls back to per-frame stepping when the pose batch fails", async () => {
    tauri.failOn = "get_animated_pose_batch";
    const context = makeContext([]);
    const treads: number[] = [];
    context.onBeforeFrame = (t) => {
      treads.push(t);
    };
    const errors: string[] = [];
    const completed = vi.fn();

    await runExport(
      context,
      { format: "mp4", resolution: { width: 16, height: 16 }, mp4Crop: { start: 0, end: 0.05 } },
      { onProgress: () => {}, onComplete: completed, onError: (msg) => errors.push(msg) },
    );

    expect(errors).toEqual([]);
    expect(completed).toHaveBeenCalledTimes(1);
    expect(poseHooks.primeExportPoseBatch).not.toHaveBeenCalled();
    expect(treads).toEqual([0, 1 / 30, 0]);
    expect(tauri.calls.map((call) => call.cmd)).toEqual([
      "video_encode_start",
      "get_animated_pose_batch",
      "video_encode_frame",
      "video_encode_frame",
      "video_encode_finish",
    ]);
  });

  it("aborts after a pending frame encode settles when the modal closes", async () => {
    const abort = new AbortController();
    tauri.onInvoke = (cmd) => {
      if (cmd === "video_encode_frame") abort.abort();
    };
    const context = makeContext([]);
    context.signal = abort.signal;
    const errors: string[] = [];
    const completed = vi.fn();

    await runExport(
      context,
      { format: "mp4", resolution: { width: 16, height: 16 }, mp4Crop: { start: 0, end: 0.1 } },
      { onProgress: () => {}, onComplete: completed, onError: (msg) => errors.push(msg) },
    );

    expect(errors).toEqual([]);
    expect(completed).not.toHaveBeenCalled();
    expect(tauri.calls.map((call) => call.cmd)).toEqual([
      "video_encode_start",
      "video_encode_frame",
      "video_encode_abort",
    ]);
  });

  it("sends captured frames to the encoder in order", async () => {
    let frameIndex = 0;
    const spy = vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(((
      callback: BlobCallback,
    ) => {
      callback(new Blob([new Uint8Array([frameIndex++])]));
    }) as typeof HTMLCanvasElement.prototype.toBlob);

    try {
      await runExport(
        makeContext([]),
        { format: "mp4", resolution: { width: 16, height: 16 }, mp4Crop: { start: 0, end: 0.1 } },
        callbacks,
      );
    } finally {
      spy.mockRestore();
    }

    const bodies = tauri.calls
      .filter((call) => call.cmd === "video_encode_frame")
      .map((call) => Array.from(call.args as Uint8Array));
    expect(bodies).toEqual([[0], [1], [2]]);
  });

  it("waits for the previous frame encode before invoking the next", async () => {
    const invokeMock = vi.mocked(invoke);
    const original = invokeMock.getMockImplementation()!;
    let releaseFirst!: () => void;
    let framesSent = 0;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    invokeMock.mockImplementation(async (cmd: string, args?: any, options?: any) => {
      if (cmd === "video_encode_frame" && ++framesSent === 1) await gate;
      return original(cmd, args, options);
    });

    try {
      const run = runExport(
        makeContext([]),
        { format: "mp4", resolution: { width: 16, height: 16 }, mp4Crop: { start: 0, end: 0.1 } },
        callbacks,
      );
      await vi.waitFor(() => expect(framesSent).toBe(1));
      // Frame 1 may step its pose and capture, but its encode invoke waits.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(framesSent).toBe(1);
      releaseFirst();
      await run;
    } finally {
      releaseFirst();
      invokeMock.mockImplementation(original);
    }

    expect(tauri.calls.filter((call) => call.cmd === "video_encode_frame")).toHaveLength(3);
  });

  it("encodes video frames at JPEG quality 0.85", async () => {
    const qualities: Array<{ type?: string; quality?: number }> = [];
    const spy = vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(((
      callback: BlobCallback,
      type?: string,
      quality?: number,
    ) => {
      qualities.push({ type, quality });
      callback(new Blob([new Uint8Array([1, 2, 3])]));
    }) as typeof HTMLCanvasElement.prototype.toBlob);

    try {
      await runExport(
        makeContext([]),
        { format: "mp4", resolution: { width: 16, height: 16 }, mp4Crop: { start: 0, end: 0.05 } },
        callbacks,
      );
    } finally {
      spy.mockRestore();
    }

    expect(qualities).toEqual([
      { type: "image/jpeg", quality: 0.85 },
      { type: "image/jpeg", quality: 0.85 },
    ]);
  });
});

describe("export sound", () => {
  type MockAudioFrame = { bytes: Uint8Array; samples: number };

  function makeAudioTrack(count: number) {
    const frames: MockAudioFrame[] = Array.from({ length: count }, (_, i) => ({
      bytes: new Uint8Array([i % 256, (i + 7) % 256, 9]),
      samples: 1024,
    }));
    return { frames, sampleRate: 48000 as const, channels: 2 as const, bitrate: 192000 as const };
  }

  function decodeAudioBodies(bodies: Uint8Array[]): Array<{ bytes: number[]; samples: number }> {
    const frames: Array<{ bytes: number[]; samples: number }> = [];
    for (const body of bodies) {
      const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
      const count = view.getUint32(0, false);
      expect(count).toBeGreaterThan(0);
      let offset = 4;
      for (let i = 0; i < count; i += 1) {
        const length = view.getUint32(offset, false);
        const samples = view.getUint32(offset + 4, false);
        frames.push({ bytes: Array.from(body.subarray(offset + 8, offset + 8 + length)), samples });
        offset += 8 + length;
      }
      expect(offset).toBe(body.byteLength);
    }
    return frames;
  }

  const stageInfo = { start_time_code: 10, end_time_code: 110, time_codes_per_second: 24 };

  function enableAudio() {
    audioExport.renderState.audioSources = [{ file_path: "/tmp/a.mp3" }];
    audioExport.stageState.stageInfo = stageInfo;
  }

  it("uploads the mixed track in batches before the first frame", async () => {
    const track = makeAudioTrack(130);
    audioExport.mixdown.mockResolvedValue(track);
    enableAudio();
    const errors: string[] = [];
    const completed = vi.fn();

    await runExport(
      makeContext([]),
      {
        format: "mp4",
        resolution: { width: 16, height: 16 },
        mp4Crop: { start: 0.1, end: 0.2 },
        exportSound: true,
      },
      { onProgress: () => {}, onComplete: completed, onError: (msg) => errors.push(msg) },
    );

    expect(errors).toEqual([]);
    expect(completed).toHaveBeenCalledTimes(1);
    expect(audioExport.mixdown).toHaveBeenCalledTimes(1);
    expect(audioExport.mixdown).toHaveBeenCalledWith(audioExport.renderState.audioSources, {
      rangeStart: 10.1,
      rangeEnd: 10.2,
      tcps: 24,
      stageStart: 10,
      stageEnd: 110,
    });

    const cmds = tauri.calls.map((call) => call.cmd);
    const audioIndices = cmds
      .map((cmd, index) => (cmd === "video_encode_audio" ? index : -1))
      .filter((index) => index >= 0);
    const firstFrameIndex = cmds.indexOf("video_encode_frame");
    expect(audioIndices).toHaveLength(3);
    expect(audioIndices[0]).toBeGreaterThan(cmds.indexOf("video_encode_start"));
    expect(Math.max(...audioIndices)).toBeLessThan(firstFrameIndex);

    const audioCalls = audioIndices.map((index) => tauri.calls[index]);
    const bodies = audioCalls.map((call) => call.args as Uint8Array);
    expect(
      bodies.map((body) => new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0, false)),
    ).toEqual([64, 64, 2]);
    expect(audioCalls[0].options).toEqual({
      headers: { "x-usdbee-session": "1", "x-usdbee-audio": "48000/2/192000" },
    });
    expect(audioCalls[1].options).toEqual({ headers: { "x-usdbee-session": "1" } });
    expect(audioCalls[2].options).toEqual({ headers: { "x-usdbee-session": "1" } });
    expect(decodeAudioBodies(bodies)).toEqual(
      track.frames.map((frame) => ({ bytes: Array.from(frame.bytes), samples: frame.samples })),
    );
  });

  it("keeps the export video-only when mixdown returns null", async () => {
    audioExport.mixdown.mockResolvedValue(null);
    enableAudio();
    const errors: string[] = [];
    const completed = vi.fn();

    await runExport(
      makeContext([]),
      {
        format: "mp4",
        resolution: { width: 16, height: 16 },
        mp4Crop: { start: 0, end: 0.05 },
        exportSound: true,
      },
      { onProgress: () => {}, onComplete: completed, onError: (msg) => errors.push(msg) },
    );

    expect(errors).toEqual([]);
    expect(completed).toHaveBeenCalledTimes(1);
    expect(audioExport.mixdown).toHaveBeenCalledTimes(1);
    expect(tauri.calls.map((call) => call.cmd)).toEqual([
      "video_encode_start",
      "video_encode_frame",
      "video_encode_frame",
      "video_encode_finish",
    ]);
  });

  it("does not mix audio when export sound is off", async () => {
    enableAudio();
    const errors: string[] = [];
    const completed = vi.fn();

    await runExport(
      makeContext([]),
      {
        format: "mp4",
        resolution: { width: 16, height: 16 },
        mp4Crop: { start: 0, end: 0.05 },
        exportSound: false,
      },
      { onProgress: () => {}, onComplete: completed, onError: (msg) => errors.push(msg) },
    );

    expect(errors).toEqual([]);
    expect(completed).toHaveBeenCalledTimes(1);
    expect(audioExport.mixdown).not.toHaveBeenCalled();
    expect(tauri.calls.map((call) => call.cmd)).toEqual([
      "video_encode_start",
      "video_encode_frame",
      "video_encode_frame",
      "video_encode_finish",
    ]);
  });

  it("does not send an empty audio batch", async () => {
    audioExport.mixdown.mockResolvedValue(makeAudioTrack(0));
    enableAudio();
    const errors: string[] = [];
    const completed = vi.fn();

    await runExport(
      makeContext([]),
      {
        format: "mp4",
        resolution: { width: 16, height: 16 },
        mp4Crop: { start: 0, end: 0.05 },
        exportSound: true,
      },
      { onProgress: () => {}, onComplete: completed, onError: (msg) => errors.push(msg) },
    );

    expect(errors).toEqual([]);
    expect(completed).toHaveBeenCalledTimes(1);
    expect(tauri.calls.map((call) => call.cmd)).not.toContain("video_encode_audio");
  });

  it("keeps exporting video when the audio upload fails", async () => {
    tauri.failOn = "video_encode_audio";
    audioExport.mixdown.mockResolvedValue(makeAudioTrack(2));
    enableAudio();
    const errors: string[] = [];
    const completed = vi.fn();

    await runExport(
      makeContext([]),
      {
        format: "mp4",
        resolution: { width: 16, height: 16 },
        mp4Crop: { start: 0, end: 0.05 },
        exportSound: true,
      },
      { onProgress: () => {}, onComplete: completed, onError: (msg) => errors.push(msg) },
    );

    expect(errors).toEqual([]);
    expect(completed).toHaveBeenCalledTimes(1);
    expect(tauri.calls.map((call) => call.cmd)).toEqual([
      "video_encode_start",
      "video_encode_audio",
      "video_encode_frame",
      "video_encode_frame",
      "video_encode_finish",
    ]);
    expect(notificationStore.history.some((notice) => notice.kind === "warning")).toBe(true);
    const warnings = notificationStore.history.filter((notice) => notice.kind === "warning");
    expect(warnings).toHaveLength(1);
    expect(warnings[0].text).toContain("skipped");
  });

  it("warns that export audio is truncated when a later audio batch fails", async () => {
    let audioCalls = 0;
    tauri.onInvoke = (cmd) => {
      if (cmd === "video_encode_audio" && ++audioCalls === 2) {
        throw new Error("second audio batch failed");
      }
    };
    audioExport.mixdown.mockResolvedValue(makeAudioTrack(130));
    enableAudio();
    const errors: string[] = [];
    const completed = vi.fn();

    await runExport(
      makeContext([]),
      {
        format: "mp4",
        resolution: { width: 16, height: 16 },
        mp4Crop: { start: 0, end: 0.05 },
        exportSound: true,
      },
      { onProgress: () => {}, onComplete: completed, onError: (msg) => errors.push(msg) },
    );

    expect(errors).toEqual([]);
    expect(completed).toHaveBeenCalledTimes(1);
    expect(tauri.calls.filter((call) => call.cmd === "video_encode_audio")).toHaveLength(2);
    const warnings = notificationStore.history.filter((notice) => notice.kind === "warning");
    expect(warnings).toHaveLength(1);
    expect(warnings[0].text).toContain("Export audio truncated");
    expect(warnings[0].text).toContain("second audio batch failed");
  });
});
