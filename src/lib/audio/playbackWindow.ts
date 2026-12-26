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

function normalizeMode(mode: string): string {
  return KNOWN_MODES.has(mode) ? mode : "onceFromStart";
}

export function resolveWindow(
  source: AudioSourceInfo,
  stage: { stageStart: number; stageEnd: number },
): { ws: number; we: number } {
  const mode = normalizeMode(source.playback_mode);
  const usesEndTime = mode === "onceFromStartToEnd" || mode === "loopFromStartToEnd";
  let ws = mode === "loopFromStage" ? stage.stageStart : source.start_time;
  let we = Infinity;
  if (usesEndTime) we = source.end_time;
  else if (mode === "loopFromStart" || mode === "loopFromStage") we = stage.stageEnd;

  if (usesEndTime && source.end_time < source.start_time) {
    ws = source.end_time;
    we = source.start_time;
  }
  return { ws, we };
}

export function sourcePlaybackAt(
  source: AudioSourceInfo,
  clock: PlaybackClock,
  fileDuration: number | null,
): SourcePlayback {
  if (clock.stageEnd <= clock.stageStart || !(clock.tcps > 0)) {
    return { active: false, offsetSeconds: 0 };
  }

  const mode = normalizeMode(source.playback_mode);
  const window = resolveWindow(source, clock);
  if (clock.time < window.ws || clock.time >= window.we) {
    return { active: false, offsetSeconds: 0 };
  }

  const elapsed = (clock.time - window.ws) / clock.tcps;
  if (!isLoopingMode(mode)) {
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
