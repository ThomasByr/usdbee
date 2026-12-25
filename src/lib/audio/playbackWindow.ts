// Pure playback-window math for one audio source at one stage time (Ruling 2).
// Window bounds are time codes; file offsets are seconds.
import type { AudioSourceInfo } from "../stage/types";

export interface PlaybackClock {
  stageStart: number;
  stageEnd: number;
  tcps: number;
  time: number;
}

export interface SourcePlayback {
  active: boolean;
  offsetSeconds: number;
}

const LOOP_MODES = new Set(["loopFromStart", "loopFromStartToEnd", "loopFromStage"]);
const KNOWN_MODES = new Set(["onceFromStart", "onceFromStartToEnd", ...LOOP_MODES]);

export function isLoopingMode(mode: string): boolean {
  return LOOP_MODES.has(mode);
}

export function sourcePlaybackAt(
  source: AudioSourceInfo,
  clock: PlaybackClock,
  fileDuration: number | null,
): SourcePlayback {
  if (clock.stageEnd <= clock.stageStart || !(clock.tcps > 0)) {
    return { active: false, offsetSeconds: 0 };
  }

  const mode = KNOWN_MODES.has(source.playback_mode) ? source.playback_mode : "onceFromStart";
  const window = playbackWindow(source, clock, mode);
  if (clock.time < window.start || clock.time >= window.end) {
    return { active: false, offsetSeconds: 0 };
  }

  const elapsed = (clock.time - window.start) / clock.tcps;
  if (!window.looping) {
    const offsetSeconds = source.media_offset + elapsed;
    const active = fileDuration === null || offsetSeconds < fileDuration;
    return { active, offsetSeconds };
  }

  if (fileDuration === null || !(fileDuration > 0)) {
    return { active: true, offsetSeconds: source.media_offset + elapsed };
  }
  // First pass plays mediaOffset..file end; later passes restart at file start.
  const firstPass = fileDuration - source.media_offset;
  if (elapsed < firstPass) {
    return { active: true, offsetSeconds: source.media_offset + elapsed };
  }
  const remainder = elapsed - firstPass;
  return {
    active: true,
    offsetSeconds: ((remainder % fileDuration) + fileDuration) % fileDuration,
  };
}

function playbackWindow(
  source: AudioSourceInfo,
  clock: PlaybackClock,
  mode: string,
): { start: number; end: number; looping: boolean } {
  const looping = isLoopingMode(mode);
  let start = mode === "loopFromStage" ? clock.stageStart : source.start_time;
  let end = Infinity;
  if (mode === "onceFromStartToEnd" || mode === "loopFromStartToEnd") end = source.end_time;
  else if (mode === "loopFromStart" || mode === "loopFromStage") end = clock.stageEnd;

  const usesEndTime = mode === "onceFromStartToEnd" || mode === "loopFromStartToEnd";
  if (usesEndTime && source.end_time < source.start_time) {
    start = source.end_time;
    end = source.start_time;
  }
  return { start, end, looping };
}
