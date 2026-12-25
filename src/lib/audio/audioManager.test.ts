import { describe, expect, it } from "vitest";
import type { AudioSourceInfo } from "../stage/types";
import type { PlaybackClock } from "./playbackWindow";
import { planAudioActions } from "./planActions";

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

const A = src({ path: "/World/A", playback_mode: "onceFromStart", start_time: 240 });
const B = src({ path: "/World/B", playback_mode: "loopFromStage" });

function clock(time: number, over: Partial<PlaybackClock> = {}): PlaybackClock {
  return { stageStart: 0, stageEnd: 2400, tcps: 24, time, ...over };
}

function durations(entries: Array<[string, number]> = []): Map<string, number> {
  return new Map(entries);
}

describe("planAudioActions", () => {
  it("starts every audible source at its computed file offset", () => {
    const plan = planAudioActions(
      [A, B],
      clock(300),
      true,
      durations([
        [A.path, 10],
        [B.path, 30],
      ]),
      new Map(),
    );
    expect(plan.stop).toEqual([]);
    expect(plan.seek).toEqual([]);
    expect(plan.start).toEqual([
      { path: A.path, offsetSeconds: 2.5 },
      { path: B.path, offsetSeconds: 12.5 },
    ]);
  });

  it("leaves in-sync sources alone and seeks only past the 0.25 s threshold", () => {
    const durationsMap = durations([
      [A.path, 10],
      [B.path, 30],
    ]);
    const inSync = planAudioActions(
      [A, B],
      clock(300),
      true,
      durationsMap,
      new Map([
        [A.path, 2.5],
        [B.path, 12.5],
      ]),
    );
    expect(inSync).toEqual({ stop: [], start: [], seek: [] });

    const withinThreshold = planAudioActions(
      [A, B],
      clock(300),
      true,
      durationsMap,
      new Map([
        [A.path, 2.3],
        [B.path, 12.5],
      ]),
    );
    expect(withinThreshold).toEqual({ stop: [], start: [], seek: [] });

    const atThreshold = planAudioActions(
      [A, B],
      clock(300),
      true,
      durationsMap,
      new Map([
        [A.path, 2.25],
        [B.path, 12.5],
      ]),
    );
    expect(atThreshold.seek).toEqual([]);

    const drifted = planAudioActions(
      [A, B],
      clock(300),
      true,
      durationsMap,
      new Map([
        [A.path, 2.1],
        [B.path, 12.5],
      ]),
    );
    expect(drifted.stop).toEqual([]);
    expect(drifted.start).toEqual([]);
    expect(drifted.seek).toEqual([{ path: A.path, offsetSeconds: 2.5 }]);
  });

  it("stops every active source when playback stops", () => {
    const plan = planAudioActions(
      [A, B],
      clock(300),
      false,
      durations([
        [A.path, 10],
        [B.path, 30],
      ]),
      new Map([
        [A.path, 2.5],
        [B.path, 12.5],
      ]),
    );
    expect(plan.stop).toEqual([A.path, B.path]);
    expect(plan.start).toEqual([]);
    expect(plan.seek).toEqual([]);
  });

  it("starts only the sources whose window contains the playhead time", () => {
    const plan = planAudioActions(
      [A, B],
      clock(100),
      true,
      durations([
        [A.path, 10],
        [B.path, 30],
      ]),
      new Map(),
    );
    expect(plan.stop).toEqual([]);
    expect(plan.seek).toEqual([]);
    expect(plan.start).toEqual([{ path: B.path, offsetSeconds: 100 / 24 }]);
  });

  it("never starts a looping source whose file duration is unknown", () => {
    const plan = planAudioActions([A, B], clock(100), true, durations([[A.path, 10]]), new Map());
    expect(plan.start).toEqual([]);
    expect(plan.stop).toEqual([]);
    expect(plan.seek).toEqual([]);
  });

  it("ignores sources without a resolved file path", () => {
    const missing = src({
      path: "/World/C",
      playback_mode: "loopFromStage",
      file_path: null,
    });
    const plan = planAudioActions(
      [A, missing],
      clock(300),
      true,
      durations([
        [A.path, 10],
        [missing.path, 30],
      ]),
      new Map(),
    );
    expect(plan.start).toEqual([{ path: A.path, offsetSeconds: 2.5 }]);
    expect(plan.stop).toEqual([]);
    expect(plan.seek).toEqual([]);
    expect(plan.start.some((action) => action.path === missing.path)).toBe(false);
  });
});
