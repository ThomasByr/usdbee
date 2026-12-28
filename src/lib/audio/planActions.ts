// Pure per-frame reconcile: compares the wanted audio state at one stage time
// with the sources currently sounding. THREE-free so tests import no Web Audio.
import type { AudioSourceInfo } from "../stage/types";
import { isLoopingMode, sourcePlaybackAt, type PlaybackClock } from "./playbackWindow";

export const AUDIO_SEEK_THRESHOLD_SECONDS = 0.25;

export interface AudioAction {
  path: string;
  offsetSeconds: number;
}

export interface AudioPlan {
  stop: string[];
  start: AudioAction[];
  seek: AudioAction[];
}

export function planAudioActions(
  sources: AudioSourceInfo[],
  clock: PlaybackClock,
  playing: boolean,
  durations: Map<string, number>,
  active: Map<string, number>,
): AudioPlan {
  const plan: AudioPlan = { stop: [], start: [], seek: [] };
  const audible = new Map<string, number>();
  const loopingPaths = new Set<string>();

  if (playing) {
    for (const source of sources) {
      if (source.file_path === null) continue;
      // Only a decoded buffer (hence a known duration) can be started: a
      // looping source needs it to wrap the offset, and an undecoded one has
      // nothing to play yet.
      const duration = durations.get(source.path);
      if (duration === undefined) continue;
      const playback = sourcePlaybackAt(source, clock, duration);
      if (playback.active) {
        audible.set(source.path, playback.offsetSeconds);
        if (isLoopingMode(source.playback_mode)) loopingPaths.add(source.path);
      }
    }
  }

  for (const path of active.keys()) {
    if (!audible.has(path)) plan.stop.push(path);
  }
  for (const [path, offsetSeconds] of audible) {
    const current = active.get(path);
    if (current === undefined) {
      plan.start.push({ path, offsetSeconds });
    } else {
      const raw = Math.abs(current - offsetSeconds);
      const duration = durations.get(path) ?? 0;
      const wrapped =
        loopingPaths.has(path) && duration > 0 ? Math.min(raw % duration, duration - (raw % duration)) : raw;
      if (wrapped > AUDIO_SEEK_THRESHOLD_SECONDS) plan.seek.push({ path, offsetSeconds });
    }
  }

  return plan;
}
