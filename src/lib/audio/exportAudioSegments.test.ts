import { describe, expect, it } from "vitest";
import type { AudioSourceInfo } from "../stage/types";
import { exportAudioSegments, type ExportWindow } from "./exportAudioSegments";

const CLOCK: ExportWindow = { rangeStart: 240, rangeEnd: 1440, tcps: 24, stageStart: 0, stageEnd: 2400 };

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

describe("exportAudioSegments", () => {
  it("maps a onceFromStart window into the export range", () => {
    const source = src({ playback_mode: "onceFromStart", start_time: 480 });
    expect(exportAudioSegments(source, CLOCK, 100)).toEqual([{ at: 10, offset: 0, until: 50, loops: false }]);
  });

  it("covers the whole range for loopFromStage", () => {
    const source = src({ playback_mode: "loopFromStage", start_time: 1000, end_time: 2000 });
    expect(exportAudioSegments(source, CLOCK, 10)).toEqual([{ at: 0, offset: 0, until: 50, loops: true }]);
  });

  it("returns no segments when the window starts after the range", () => {
    const source = src({ playback_mode: "onceFromStart", start_time: 1700 });
    expect(exportAudioSegments(source, CLOCK, 100)).toEqual([]);
  });

  it("returns no segments when the window ends before the range", () => {
    const source = src({ playback_mode: "onceFromStartToEnd", start_time: 0, end_time: 120 });
    expect(exportAudioSegments(source, CLOCK, 100)).toEqual([]);
  });

  it("enters mid-range at the elapsed file offset", () => {
    const source = src({ playback_mode: "onceFromStartToEnd", start_time: 0, end_time: 960 });
    expect(exportAudioSegments(source, CLOCK, 100)).toEqual([{ at: 0, offset: 10, until: 30, loops: false }]);
  });

  it("wraps a looping mid-entry offset onto the second pass", () => {
    const source = src({
      playback_mode: "loopFromStartToEnd",
      start_time: 0,
      end_time: 1920,
      media_offset: 3,
    });
    expect(exportAudioSegments(source, CLOCK, 10)).toEqual([{ at: 0, offset: 3, until: 50, loops: true }]);
  });

  it("resolves an inverted window", () => {
    const source = src({ playback_mode: "onceFromStartToEnd", start_time: 960, end_time: 480 });
    expect(exportAudioSegments(source, CLOCK, 100)).toEqual([{ at: 10, offset: 0, until: 30, loops: false }]);
  });

  it("clamps a onceFromStart window at the range end", () => {
    const source = src({ playback_mode: "onceFromStart", start_time: 0 });
    expect(exportAudioSegments(source, CLOCK, 100)).toEqual([{ at: 0, offset: 10, until: 50, loops: false }]);
  });

  it("returns no segments for loopFromStage on a degenerate stage", () => {
    const source = src({ playback_mode: "loopFromStage" });
    expect(exportAudioSegments(source, { ...CLOCK, stageStart: 100, stageEnd: 100 }, 10)).toEqual([]);
    expect(exportAudioSegments(source, { ...CLOCK, stageStart: 100, stageEnd: 90 }, 10)).toEqual([]);
  });
});
