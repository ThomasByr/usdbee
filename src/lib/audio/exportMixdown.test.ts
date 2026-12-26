import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AudioSourceInfo } from "../stage/types";
import { notificationStore } from "../notifications/notificationStore.svelte";
import { encodeAudioBody, mixdownExportAudio } from "./exportMixdown";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => `asset://${path}`,
}));

const CLOCK = { rangeStart: 0, rangeEnd: 48, tcps: 24, stageStart: 0, stageEnd: 2400 };
const SAMPLE_RATE = 48000;

function src(over: Partial<AudioSourceInfo>): AudioSourceInfo {
  return {
    path: "/World/Audio",
    name: "Audio",
    type_name: "SpatialAudio",
    file_path: "/tmp/audio.wav",
    gain: 1,
    aural_mode: "spatial",
    playback_mode: "onceFromStart",
    start_time: 0,
    end_time: 0,
    media_offset: 0,
    transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    ...over,
  };
}

interface BufferSourceRecord {
  buffer: unknown;
  loop: boolean;
  loopStart: number;
  loopEnd: number;
  connectedTo: unknown[];
  starts: number[][];
  stops: number[][];
}

interface GainRecord {
  gain: { value: number };
  connectedTo: unknown[];
}

interface AudioDataRecord {
  numberOfFrames: number;
  numberOfChannels: number;
  sampleRate: number;
  timestamp: number;
  data: Float32Array;
}

interface HarnessOptions {
  supported?: boolean;
  encodeError?: boolean;
  renderedLength?: number;
  decodeOutcomes?: Array<"ok" | "fail">;
  bufferDuration?: number;
  chunkDurations?: Array<number | null>;
}

function makeBuffer(duration: number): FakeBuffer {
  return {
    duration,
    length: Math.round(duration * SAMPLE_RATE),
    numberOfChannels: 2,
    sampleRate: SAMPLE_RATE,
    getChannelData: () => new Float32Array(0),
  };
}

interface FakeBuffer {
  duration: number;
  length: number;
  numberOfChannels: number;
  sampleRate: number;
  getChannelData(channel: number): Float32Array;
}

function installHarness(options: HarnessOptions = {}) {
  const record = {
    contexts: [] as Array<{ length: number; numberOfChannels: number; sampleRate: number }>,
    destination: null as unknown,
    gains: [] as GainRecord[],
    sources: [] as BufferSourceRecord[],
    audioData: [] as AudioDataRecord[],
    encoderConfigs: [] as unknown[],
    supportConfigs: [] as unknown[],
    fetchedUrls: [] as string[],
  };
  const outcomes = [...(options.decodeOutcomes ?? [])];

  class FakeGainNode implements GainRecord {
    gain = { value: 1 };
    connectedTo: unknown[] = [];
    connect(target: unknown): void {
      this.connectedTo.push(target);
    }
  }

  class FakeBufferSource implements BufferSourceRecord {
    buffer: unknown = null;
    loop = false;
    loopStart = 0;
    loopEnd = 0;
    connectedTo: unknown[] = [];
    starts: number[][] = [];
    stops: number[][] = [];
    connect(target: unknown): void {
      this.connectedTo.push(target);
    }
    start(...args: number[]): void {
      this.starts.push(args);
    }
    stop(...args: number[]): void {
      this.stops.push(args);
    }
  }

  class FakeOfflineAudioContext {
    destination = { name: "destination" };

    constructor(
      public numberOfChannels: number,
      public length: number,
      public sampleRate: number,
    ) {
      record.contexts.push({ length, numberOfChannels, sampleRate });
      record.destination = this.destination;
    }

    createGain(): FakeGainNode {
      const node = new FakeGainNode();
      record.gains.push(node);
      return node;
    }

    createBufferSource(): FakeBufferSource {
      const node = new FakeBufferSource();
      record.sources.push(node);
      return node;
    }

    async decodeAudioData(): Promise<FakeBuffer> {
      if (outcomes.shift() === "fail") throw new Error("decode failed");
      return makeBuffer(options.bufferDuration ?? 5);
    }

    async startRendering(): Promise<FakeBuffer> {
      const length = options.renderedLength ?? this.length;
      const channels = [new Float32Array(length), new Float32Array(length)];
      channels[0].forEach((_, index) => {
        channels[0][index] = index;
        channels[1][index] = 100000 + index;
      });
      return {
        duration: length / SAMPLE_RATE,
        length,
        numberOfChannels: 2,
        sampleRate: SAMPLE_RATE,
        getChannelData: (channel: number) => channels[channel],
      };
    }
  }

  class FakeAudioData {
    constructor(public init: AudioDataRecord & { format: string }) {
      record.audioData.push(init);
    }
    close(): void {}
  }

  class FakeAudioEncoder {
    static isConfigSupported = vi.fn(async (config: unknown) => {
      record.supportConfigs.push(config);
      return { supported: options.supported ?? true };
    });

    constructor(
      private readonly callbacks: {
        output: (chunk: {
          byteLength: number;
          duration: number | null;
          copyTo: (target: Uint8Array) => void;
        }) => void;
        error: (error: unknown) => void;
      },
    ) {}

    configure(config: unknown): void {
      record.encoderConfigs.push(config);
    }

    encode(data: FakeAudioData): void {
      if (options.encodeError) {
        this.callbacks.error(new Error("encode failed"));
        return;
      }
      const bytes = new Uint8Array([data.init.numberOfFrames % 256, 7, 9]);
      const overridden = options.chunkDurations?.[record.audioData.length - 1];
      this.callbacks.output({
        byteLength: bytes.length,
        duration: overridden === undefined ? (data.init.numberOfFrames * 1e6) / SAMPLE_RATE : overridden,
        copyTo: (target) => target.set(bytes),
      });
    }

    async flush(): Promise<void> {}
    close(): void {}
  }

  vi.stubGlobal("OfflineAudioContext", FakeOfflineAudioContext);
  vi.stubGlobal("AudioEncoder", FakeAudioEncoder);
  vi.stubGlobal("AudioData", FakeAudioData);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      record.fetchedUrls.push(url);
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) };
    }),
  );

  return { record, FakeAudioEncoder, FakeAudioData };
}

function warnings(): Array<{ kind: string; text: string }> {
  return notificationStore.history.filter((notice) => notice.kind === "warning");
}

beforeEach(() => {
  notificationStore.clearAll();
});

afterEach(() => {
  vi.unstubAllGlobals();
  notificationStore.clearAll();
});

describe("encodeAudioBody", () => {
  it("writes the BE frame count, per-frame len/samples and frame bytes", () => {
    expect(Array.from(encodeAudioBody([]))).toEqual([0, 0, 0, 0]);

    const body = encodeAudioBody([
      { bytes: new Uint8Array([1, 2, 3]), samples: 1024 },
      { bytes: new Uint8Array([4, 5]), samples: 2 },
    ]);
    expect(Array.from(body)).toEqual([
      0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 4, 0, 1, 2, 3, 0, 0, 0, 2, 0, 0, 0, 2, 4, 5,
    ]);
  });
});

describe("mixdownExportAudio gate", () => {
  it("returns null with one warning when the AAC encoder is unsupported", async () => {
    const { record } = installHarness({ supported: false });

    const track = await mixdownExportAudio([src({})], CLOCK);

    expect(track).toBeNull();
    expect(warnings()).toHaveLength(1);
    expect(record.supportConfigs[0]).toEqual({
      codec: "mp4a.40.2",
      sampleRate: 48000,
      numberOfChannels: 2,
      bitrate: 192000,
    });
    expect(record.contexts).toHaveLength(0);
    expect(record.fetchedUrls).toHaveLength(0);
  });

  it("returns null with one warning when AudioEncoder is missing", async () => {
    installHarness();
    vi.stubGlobal("AudioEncoder", undefined);

    const track = await mixdownExportAudio([src({})], CLOCK);

    expect(track).toBeNull();
    expect(warnings()).toHaveLength(1);
  });

  it("returns null with one warning when there are no usable sources", async () => {
    installHarness();

    expect(await mixdownExportAudio([], CLOCK)).toBeNull();
    expect(warnings()).toHaveLength(1);

    notificationStore.clearAll();
    expect(await mixdownExportAudio([src({ file_path: null })], CLOCK)).toBeNull();
    expect(warnings()).toHaveLength(1);
  });
});

describe("mixdownExportAudio scheduling", () => {
  it("schedules a loopFromStage segment as a looping source with authored gain", async () => {
    const { record } = installHarness({ bufferDuration: 5 });

    const track = await mixdownExportAudio([src({ playback_mode: "loopFromStage", gain: 0.25 })], CLOCK);

    expect(track).not.toBeNull();
    expect(record.fetchedUrls).toEqual(["asset:///tmp/audio.wav"]);
    expect(record.gains).toHaveLength(1);
    expect(record.gains[0].gain.value).toBe(0.25);
    expect(record.sources).toHaveLength(1);
    const source = record.sources[0];
    expect(source.buffer).not.toBeNull();
    expect(source.loop).toBe(true);
    expect(source.loopStart).toBe(0);
    expect(source.loopEnd).toBe(5);
    expect(source.connectedTo).toEqual([record.gains[0]]);
    expect(record.gains[0].connectedTo).toHaveLength(1);
    expect(record.gains[0].connectedTo[0]).toBe(record.destination);
    expect(source.starts).toEqual([[0, 0]]);
    expect(source.stops).toEqual([[2]]);
    expect(record.encoderConfigs[0]).toEqual({
      codec: "mp4a.40.2",
      sampleRate: 48000,
      numberOfChannels: 2,
      bitrate: 192000,
    });
    expect(track!.sampleRate).toBe(48000);
    expect(track!.channels).toBe(2);
    expect(track!.bitrate).toBe(192000);
    expect(track!.frames.length).toBe(Math.ceil(96000 / 1024));
    expect(warnings()).toHaveLength(0);
  });

  it("clamps a negative authored gain to zero", async () => {
    const { record } = installHarness();

    await mixdownExportAudio([src({ gain: -2 })], CLOCK);

    expect(record.gains[0].gain.value).toBe(0);
  });
});

describe("mixdownExportAudio slicing and encoding", () => {
  it("slices rendered PCM into 1024-frame planar AudioData", async () => {
    const { record } = installHarness({ renderedLength: 2050 });

    const track = await mixdownExportAudio([src({})], CLOCK);

    expect(record.audioData.map((chunk) => chunk.numberOfFrames)).toEqual([1024, 1024, 2]);
    expect(record.audioData.map((chunk) => chunk.timestamp)).toEqual([
      0,
      Math.round((1024 * 1e6) / SAMPLE_RATE),
      Math.round((2048 * 1e6) / SAMPLE_RATE),
    ]);
    expect(record.audioData[0].data[0]).toBe(0);
    expect(record.audioData[0].data[1024]).toBe(100000);
    expect(record.audioData[2].data[0]).toBe(2048);
    expect(record.audioData[2].data[2]).toBe(100000 + 2048);
    expect(track).not.toBeNull();
    expect(track!.frames).toHaveLength(3);
    expect(track!.frames.map((frame) => frame.samples)).toEqual([1024, 1024, 2]);
    expect(Array.from(track!.frames[2].bytes)).toEqual([2, 7, 9]);
  });

  it("skips chunks with null or zero duration and keeps only valid frames", async () => {
    const { record } = installHarness({ renderedLength: 2050, chunkDurations: [null, 0] });

    const track = await mixdownExportAudio([src({})], CLOCK);

    expect(record.audioData).toHaveLength(3);
    expect(track).not.toBeNull();
    expect(track!.frames).toHaveLength(1);
    expect(track!.frames.map((frame) => frame.samples)).toEqual([2]);
    expect(Array.from(track!.frames[0].bytes)).toEqual([2, 7, 9]);
  });

  it("returns null with one warning when every chunk has zero samples", async () => {
    installHarness({ renderedLength: 2050, chunkDurations: [null, null, null] });

    const track = await mixdownExportAudio([src({})], CLOCK);

    expect(track).toBeNull();
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0].text).toContain("AAC encoder produced no audio");
  });

  it("returns null with one warning when no audio is audible in the export range", async () => {
    const { record } = installHarness();
    const source = src({
      playback_mode: "onceFromStartToEnd",
      start_time: 0,
      end_time: 24,
    });
    const clock = { ...CLOCK, rangeStart: 48, rangeEnd: 96 };

    const track = await mixdownExportAudio([source], clock);

    expect(track).toBeNull();
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0].text).toContain("no audio is audible in the export range");
    expect(record.sources).toHaveLength(0);
  });

  it.each([
    ["non-positive tcps", { ...CLOCK, tcps: 0 }],
    ["non-positive range", { ...CLOCK, rangeEnd: CLOCK.rangeStart }],
  ])("rejects %s before fetching or decoding sources", async (_label, clock) => {
    const { record } = installHarness();

    const track = await mixdownExportAudio([src({})], clock);

    expect(track).toBeNull();
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0].text).toContain("no duration");
    expect(record.fetchedUrls).toHaveLength(0);
  });

  it("warns and returns null when the encoder signals an error", async () => {
    installHarness({ encodeError: true });

    const track = await mixdownExportAudio([src({})], CLOCK);

    expect(track).toBeNull();
    expect(warnings()).toHaveLength(1);
  });
});

describe("mixdownExportAudio decode failures", () => {
  it("skips a source that fails to decode with one warning", async () => {
    const { record } = installHarness({ decodeOutcomes: ["fail", "ok"] });

    const track = await mixdownExportAudio(
      [
        src({ path: "/World/A", name: "Broken", file_path: "/tmp/broken.wav" }),
        src({ path: "/World/B", name: "Good", file_path: "/tmp/good.wav" }),
      ],
      CLOCK,
    );

    expect(track).not.toBeNull();
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0].text).toContain("Broken");
    expect(record.gains).toHaveLength(1);
  });

  it("returns null when every source fails to decode", async () => {
    installHarness({ decodeOutcomes: ["fail"] });

    const track = await mixdownExportAudio([src({})], CLOCK);

    expect(track).toBeNull();
    expect(warnings()).toHaveLength(1);
  });
});
