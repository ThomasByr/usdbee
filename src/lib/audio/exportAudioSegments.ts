// Pure geometry mapping one audio source's playback window onto the export range.
import type { AudioSourceInfo } from "../stage/types";
import { isLoopingMode, resolveWindow, sourcePlaybackAt } from "./playbackWindow";

export interface AudioSegment {
  at: number;
  offset: number;
  until: number;
  loops: boolean;
}

export interface ExportWindow {
  rangeStart: number;
  rangeEnd: number;
  tcps: number;
  stageStart: number;
  stageEnd: number;
}

export function exportAudioSegments(
  source: AudioSourceInfo,
  clock: ExportWindow,
  fileDuration: number,
): AudioSegment[] {
  if (clock.stageEnd <= clock.stageStart || !(clock.tcps > 0) || clock.rangeEnd <= clock.rangeStart) {
    return [];
  }

  const { ws, we } = resolveWindow(source, clock);
  const entry = Math.max(ws, clock.rangeStart);
  const exit = Math.min(we, clock.rangeEnd);
  if (exit <= entry) return [];

  const playback = sourcePlaybackAt(source, { ...clock, time: entry }, fileDuration);
  if (!playback.active) return [];

  return [
    {
      at: (entry - clock.rangeStart) / clock.tcps,
      offset: playback.offsetSeconds,
      until: (exit - clock.rangeStart) / clock.tcps,
      loops: isLoopingMode(source.playback_mode),
    },
  ];
}
