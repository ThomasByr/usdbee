import { describe, expect, it } from "vitest";
import type { AudioSourceInfo } from "../stage/types";
import { isLoopingMode, resolveWindow, sourcePlaybackAt, type PlaybackClock } from "./playbackWindow";

const CLOCK: Omit<PlaybackClock, "time"> = { stageStart: 0, stageEnd: 2400, tcps: 24 };

function at(time: number, over: Partial<PlaybackClock> = {}): PlaybackClock {
  return { ...CLOCK, ...over, time };
}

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

describe("sourcePlaybackAt", () => {
  it("onceFromStart enters at startTime and is bounded by the file", () => {
    const source = src({ playback_mode: "onceFromStart", start_time: 240 });
    expect(sourcePlaybackAt(source, at(239.9), null).active).toBe(false);
    expect(sourcePlaybackAt(source, at(240), null)).toEqual({ active: true, offsetSeconds: 0 });
    expect(sourcePlaybackAt(source, at(480), null).offsetSeconds).toBeCloseTo(10);
    expect(sourcePlaybackAt(source, at(2399), null).active).toBe(true);
    expect(sourcePlaybackAt(source, at(2399), null).offsetSeconds).toBeCloseTo((2399 - 240) / 24);
    expect(sourcePlaybackAt(source, at(240), 5)).toMatchObject({ active: true, offsetSeconds: 0 });
    expect(sourcePlaybackAt(source, at(480), 10).active).toBe(false);
    expect(sourcePlaybackAt(src({ start_time: 240, media_offset: 3 }), at(240), null).offsetSeconds).toBe(3);
  });

  it("onceFromStartToEnd plays the half-open window [start, end)", () => {
    const source = src({ playback_mode: "onceFromStartToEnd", start_time: 240, end_time: 480 });
    expect(sourcePlaybackAt(source, at(239.9), null).active).toBe(false);
    expect(sourcePlaybackAt(source, at(240), null)).toEqual({ active: true, offsetSeconds: 0 });
    expect(sourcePlaybackAt(source, at(360), null).offsetSeconds).toBeCloseTo(5);
    expect(sourcePlaybackAt(source, at(479.9), null).active).toBe(true);
    expect(sourcePlaybackAt(source, at(480), null).active).toBe(false);
    expect(sourcePlaybackAt(src({ ...source, media_offset: 3 }), at(360), null).offsetSeconds).toBeCloseTo(8);
  });

  it("loopFromStart repeats from file start until stageEnd", () => {
    const source = src({ playback_mode: "loopFromStart", start_time: 240 });
    expect(sourcePlaybackAt(source, at(239.9), 10).active).toBe(false);
    expect(sourcePlaybackAt(source, at(240), 10)).toEqual({ active: true, offsetSeconds: 0 });
    expect(sourcePlaybackAt(source, at(480), 10)).toEqual({ active: true, offsetSeconds: 0 });
    expect(sourcePlaybackAt(source, at(840), 10).offsetSeconds).toBeCloseTo(5);
    expect(sourcePlaybackAt(source, at(2399), 10).active).toBe(true);
    expect(sourcePlaybackAt(source, at(2400), 10).active).toBe(false);
  });

  it("loopFromStartToEnd loops only mediaOffset on the first pass", () => {
    const source = src({
      playback_mode: "loopFromStartToEnd",
      start_time: 240,
      end_time: 960,
      media_offset: 3,
    });
    expect(sourcePlaybackAt(source, at(240), 10)).toEqual({ active: true, offsetSeconds: 3 });
    // First pass runs 3..10 (7 s), then the second pass restarts at 0.
    expect(sourcePlaybackAt(source, at(408), 10).offsetSeconds).toBeCloseTo(0);
    expect(sourcePlaybackAt(source, at(480), 10).offsetSeconds).toBeCloseTo(3);
    expect(sourcePlaybackAt(source, at(959.9), 10).active).toBe(true);
    expect(sourcePlaybackAt(source, at(960), 10).active).toBe(false);
  });

  it("loopFromStage ignores the prim's own bounds and spans the stage", () => {
    const source = src({
      playback_mode: "loopFromStage",
      start_time: 1000,
      end_time: 2000,
    });
    expect(sourcePlaybackAt(source, at(0), 10)).toEqual({ active: true, offsetSeconds: 0 });
    expect(sourcePlaybackAt(source, at(240), 10)).toEqual({ active: true, offsetSeconds: 0 });
    expect(sourcePlaybackAt(source, at(360), 10).offsetSeconds).toBeCloseTo(5);
    expect(sourcePlaybackAt(source, at(2399), 10).active).toBe(true);
    expect(sourcePlaybackAt(source, at(2400), 10).active).toBe(false);
  });

  it("enters mid-stage at the computed file offset", () => {
    const source = src({ playback_mode: "onceFromStart", start_time: 240 });
    expect(sourcePlaybackAt(source, at(360), null)).toEqual({ active: true, offsetSeconds: 5 });
  });

  it("swaps an inverted window", () => {
    const source = src({
      playback_mode: "loopFromStartToEnd",
      start_time: 960,
      end_time: 240,
    });
    expect(sourcePlaybackAt(source, at(239.9), 100).active).toBe(false);
    expect(sourcePlaybackAt(source, at(240), 100)).toEqual({ active: true, offsetSeconds: 0 });
    expect(sourcePlaybackAt(source, at(600), 100).offsetSeconds).toBeCloseTo(15);
    expect(sourcePlaybackAt(source, at(960), 100).active).toBe(false);
  });

  it("treats an unknown playback mode as onceFromStart", () => {
    const source = src({
      playback_mode: "vendorLoop",
      start_time: 240,
      end_time: 480,
    });
    expect(sourcePlaybackAt(source, at(239.9), null).active).toBe(false);
    expect(sourcePlaybackAt(source, at(240), null)).toEqual({ active: true, offsetSeconds: 0 });
    expect(sourcePlaybackAt(source, at(480), null).offsetSeconds).toBeCloseTo(10);
    expect(sourcePlaybackAt(source, at(600), null).active).toBe(true);
  });

  it("stays active with an unwrapped offset when the file duration is unknown", () => {
    const source = src({
      playback_mode: "loopFromStartToEnd",
      start_time: 240,
      end_time: 960,
      media_offset: 3,
    });
    expect(sourcePlaybackAt(source, at(480), null)).toEqual({ active: true, offsetSeconds: 13 });
    expect(sourcePlaybackAt(source, at(960), null).active).toBe(false);
  });

  it("is always inactive on a degenerate clock", () => {
    const source = src({ playback_mode: "loopFromStart", start_time: 0 });
    expect(sourcePlaybackAt(source, at(100, { stageStart: 100, stageEnd: 100 }), 10).active).toBe(false);
    expect(sourcePlaybackAt(source, at(50, { stageStart: 100, stageEnd: 90 }), 10).active).toBe(false);
  });
});

describe("resolveWindow", () => {
  const stage = { stageStart: 100, stageEnd: 2400 };

  it("resolves onceFromStart to an open-ended window", () => {
    const source = src({ playback_mode: "onceFromStart", start_time: 480, end_time: 960 });
    expect(resolveWindow(source, stage)).toEqual({ ws: 480, we: Infinity });
  });

  it("resolves onceFromStartToEnd to the authored end", () => {
    const source = src({ playback_mode: "onceFromStartToEnd", start_time: 240, end_time: 960 });
    expect(resolveWindow(source, stage)).toEqual({ ws: 240, we: 960 });
  });

  it("resolves loopFromStart to the stage end", () => {
    const source = src({ playback_mode: "loopFromStart", start_time: 240 });
    expect(resolveWindow(source, stage)).toEqual({ ws: 240, we: 2400 });
  });

  it("resolves loopFromStartToEnd to the authored end", () => {
    const source = src({ playback_mode: "loopFromStartToEnd", start_time: 240, end_time: 960 });
    expect(resolveWindow(source, stage)).toEqual({ ws: 240, we: 960 });
  });

  it("resolves loopFromStage to the whole stage", () => {
    const source = src({ playback_mode: "loopFromStage", start_time: 1000, end_time: 2000 });
    expect(resolveWindow(source, stage)).toEqual({ ws: 100, we: 2400 });
  });

  it("swaps an inverted window", () => {
    const source = src({ playback_mode: "onceFromStartToEnd", start_time: 960, end_time: 240 });
    expect(resolveWindow(source, stage)).toEqual({ ws: 240, we: 960 });
  });

  it("falls back to onceFromStart for an unknown mode", () => {
    const source = src({ playback_mode: "vendorLoop", start_time: 240, end_time: 480 });
    expect(resolveWindow(source, stage)).toEqual({ ws: 240, we: Infinity });
  });
});

describe("isLoopingMode", () => {
  it("matches only the three loop playback modes", () => {
    expect(isLoopingMode("loopFromStart")).toBe(true);
    expect(isLoopingMode("loopFromStartToEnd")).toBe(true);
    expect(isLoopingMode("loopFromStage")).toBe(true);
    expect(isLoopingMode("onceFromStart")).toBe(false);
    expect(isLoopingMode("onceFromStartToEnd")).toBe(false);
    expect(isLoopingMode("vendorLoop")).toBe(false);
  });
});
