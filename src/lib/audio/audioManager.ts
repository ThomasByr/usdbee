import * as THREE from "three";
import { convertFileSrc } from "@tauri-apps/api/core";
import type { AudioSourceInfo } from "../stage/types";
import { stageState } from "#lib/stage/stageState.svelte.js";
import { applyTransform } from "#lib/render/sceneBuilder.js";
import type { PlaybackClock } from "./playbackWindow";
import { planAudioActions } from "./planActions";

export { planAudioActions };
export type { AudioAction, AudioPlan } from "./planActions";
export { AUDIO_SEEK_THRESHOLD_SECONDS } from "./planActions";

export interface AudioManager {
  setSources(sources: AudioSourceInfo[]): void;
  update(time: number, playing: boolean): void;
  setMasterVolume(volume: number): void;
  setMuted(muted: boolean): void;
  dispose(): void;
}

export interface AudioManagerContext {
  getCamera(): THREE.Camera | null;
  getRoot(): THREE.Object3D | null;
  getIndex(): Map<string, THREE.Object3D>;
}

interface SourceEntry {
  info: AudioSourceInfo;
  audio: THREE.Audio | THREE.PositionalAudio;
  // Anchor created for a spatial source with no ancestor in the scene.
  anchor: THREE.Object3D | null;
  buffer: AudioBuffer | null;
  startedAt: number;
  startOffset: number;
}

function isLoopingMode(mode: string): boolean {
  return mode === "loopFromStart" || mode === "loopFromStartToEnd" || mode === "loopFromStage";
}

export function createAudioManager(context: AudioManagerContext): AudioManager {
  let listener: THREE.AudioListener | null = null;
  let listenerCamera: THREE.Camera | null = null;
  let generation = 0;
  let disposed = false;
  let volume = 1; // 0..1 linear
  let muted = false;
  let wasPlaying = false;
  let pointerResume: (() => void) | null = null;

  const entries = new Map<string, SourceEntry>();
  const durations = new Map<string, number>();
  const active = new Map<string, number>();

  function effectiveVolume(gain: number): number {
    return Math.max(0, gain) * (muted ? 0 : volume);
  }

  function resumeContext(): void {
    const ctx = listener?.context;
    if (!ctx || ctx.state !== "suspended") return;
    void ctx.resume().catch((e) => console.warn("usdbee: audio context resume failed:", e));
  }

  // Autoplay policy fallback: the first pointer gesture anywhere resumes a
  // context still suspended after the play press.
  function installPointerResume(): void {
    if (pointerResume || typeof window === "undefined") return;
    pointerResume = () => {
      if (pointerResume) window.removeEventListener("pointerdown", pointerResume, true);
      pointerResume = null;
      resumeContext();
    };
    window.addEventListener("pointerdown", pointerResume, true);
  }

  function ensureListener(): THREE.AudioListener | null {
    const camera = context.getCamera();
    if (!camera) return null;
    if (!listener) {
      listener = new THREE.AudioListener();
      camera.add(listener);
      listenerCamera = camera;
      installPointerResume();
    } else if (listenerCamera !== camera) {
      listenerCamera?.remove(listener);
      camera.add(listener);
      listenerCamera = camera;
    }
    return listener;
  }

  function spatialAnchor(audio: THREE.PositionalAudio, info: AudioSourceInfo): THREE.Object3D | null {
    const index = context.getIndex();
    let path = info.path;
    while (path && path !== "/") {
      const object = index.get(path);
      if (object) {
        object.add(audio);
        return null;
      }
      const cut = path.lastIndexOf("/");
      path = cut > 0 ? path.slice(0, cut) : "";
    }
    const root = context.getRoot();
    if (!root) return null;
    const anchor = new THREE.Object3D();
    // shortcut: the prim's own xformOps are not sampled after load, so an
    // animated audio prim keeps its default-time position; upgrade if audio
    // prims ever animate independently.
    applyTransform(anchor, info.transform);
    anchor.add(audio);
    root.add(anchor);
    return anchor;
  }

  function removeEntry(entry: SourceEntry): void {
    if (entry.audio.isPlaying) entry.audio.stop();
    entry.audio.disconnect();
    entry.audio.removeFromParent();
    if (entry.anchor) entry.anchor.removeFromParent();
  }

  function dropEntry(path: string): void {
    const entry = entries.get(path);
    if (!entry) return;
    removeEntry(entry);
    entries.delete(path);
    durations.delete(path);
    active.delete(path);
  }

  function applyVolumes(): void {
    for (const entry of entries.values()) {
      entry.audio.setVolume(effectiveVolume(entry.info.gain));
    }
  }

  function currentOffset(entry: SourceEntry): number {
    const ctx = listener?.context;
    if (!ctx) return entry.startOffset;
    const raw = entry.startOffset + Math.max(0, ctx.currentTime - entry.startedAt);
    const duration = durations.get(entry.info.path);
    if (isLoopingMode(entry.info.playback_mode) && duration && duration > 0) {
      return ((raw % duration) + duration) % duration;
    }
    return raw;
  }

  function stopSource(path: string): void {
    active.delete(path);
    const entry = entries.get(path);
    if (!entry) return;
    if (entry.audio.isPlaying) entry.audio.stop();
    entry.startedAt = 0;
    entry.startOffset = 0;
  }

  function startSource(path: string, offsetSeconds: number): void {
    const entry = entries.get(path);
    if (!entry || !entry.buffer) return;
    const audio = entry.audio;
    if (audio.isPlaying) audio.stop();
    audio.setBuffer(entry.buffer);
    audio.setVolume(effectiveVolume(entry.info.gain));
    audio.offset = offsetSeconds;
    audio.play();
    const ctx = listener?.context;
    entry.startedAt = ctx ? ctx.currentTime : 0;
    entry.startOffset = offsetSeconds;
    active.set(path, offsetSeconds);
  }

  function setSources(sources: AudioSourceInfo[]): void {
    if (disposed) return;
    for (const entry of entries.values()) removeEntry(entry);
    entries.clear();
    durations.clear();
    active.clear();
    wasPlaying = false;
    const gen = ++generation;

    const usable = sources.filter((source) => source.file_path !== null);
    if (usable.length === 0) return;
    const activeListener = ensureListener();
    if (!activeListener) return;

    const loader = new THREE.AudioLoader();
    for (const info of usable) {
      const filePath = info.file_path;
      if (filePath === null) continue;
      const audio =
        info.aural_mode === "nonSpatial"
          ? new THREE.Audio(activeListener)
          : new THREE.PositionalAudio(activeListener);
      if (audio instanceof THREE.PositionalAudio) audio.setRefDistance(1);
      audio.setVolume(effectiveVolume(info.gain));
      const anchor = audio instanceof THREE.PositionalAudio ? spatialAnchor(audio, info) : null;
      const entry: SourceEntry = {
        info,
        audio,
        anchor,
        buffer: null,
        startedAt: 0,
        startOffset: 0,
      };
      entries.set(info.path, entry);
      loader.load(
        convertFileSrc(filePath),
        (buffer) => {
          if (disposed || gen !== generation) return;
          entry.buffer = buffer;
          durations.set(info.path, buffer.duration);
          audio.setVolume(effectiveVolume(info.gain));
        },
        undefined,
        (error) => {
          if (disposed || gen !== generation) return;
          console.warn(`usdbee: audio load failed for ${info.name}; skipping it:`, error);
          dropEntry(info.path);
        },
      );
    }
  }

  function update(time: number, playing: boolean): void {
    if (disposed || entries.size === 0) return;
    if (!ensureListener()) return;
    if (playing && !wasPlaying) resumeContext();
    wasPlaying = playing;

    for (const [path, entry] of entries) {
      if (active.has(path)) active.set(path, currentOffset(entry));
    }

    const info = stageState.stageInfo;
    const clock: PlaybackClock = {
      stageStart: info?.start_time_code ?? 0,
      stageEnd: info?.end_time_code ?? 0,
      tcps: info?.time_codes_per_second ?? 24,
      time,
    };
    const sources = [...entries.values()].map((entry) => entry.info);
    const plan = planAudioActions(sources, clock, playing, durations, active);
    for (const path of plan.stop) stopSource(path);
    for (const action of plan.seek) {
      stopSource(action.path);
      startSource(action.path, action.offsetSeconds);
    }
    for (const action of plan.start) startSource(action.path, action.offsetSeconds);
  }

  function setMasterVolume(next: number): void {
    if (!Number.isFinite(next)) return;
    volume = Math.min(1, Math.max(0, next));
    applyVolumes();
  }

  function setMuted(next: boolean): void {
    muted = next;
    applyVolumes();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    generation++;
    for (const entry of entries.values()) removeEntry(entry);
    entries.clear();
    durations.clear();
    active.clear();
    if (pointerResume && typeof window !== "undefined") {
      window.removeEventListener("pointerdown", pointerResume, true);
    }
    pointerResume = null;
    if (listener) {
      listenerCamera?.remove(listener);
      listener.gain.disconnect();
      listener = null;
      listenerCamera = null;
    }
  }

  return { setSources, update, setMasterVolume, setMuted, dispose };
}
