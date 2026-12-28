import * as THREE from "three";
import { renderState } from "#lib/render/renderState.svelte.js";
import { stageState } from "#lib/stage/stageState.svelte.js";
import { createAudioManager, type AudioManager } from "#lib/audio/audioManager.js";
import { playbackState } from "#lib/state/playbackState.svelte.js";
import type { RendererKit } from "#lib/three/RendererKit.svelte.js";

// ---- Audio sources -------------------------------------------------------

let audioManager: AudioManager | null = null;
let audioIndex = new Map<string, THREE.Object3D>();
let audioRoot: THREE.Object3D | null = null;

// The active viewer's manager; Task 4's volume widget drives it through this.
export function getAudioManager(): AudioManager | null {
  return audioManager;
}

export function disposeAudioManager(): void {
  audioManager?.dispose();
  audioManager = null;
  audioIndex = new Map();
  audioRoot = null;
}

function indexScenePaths(root: THREE.Object3D): Map<string, THREE.Object3D> {
  // Object names are exact prim paths, as in renderState's indexByPath.
  const byPath = new Map<string, THREE.Object3D>();
  root.traverse((object) => {
    if (object.name) byPath.set(object.name, object);
  });
  return byPath;
}

function audioPlaying(viewer: RendererKit): boolean {
  return !!viewer.isPlayingAnim && !viewer.isDraggingAnim && renderState.status === "ready";
}

// Applies the audio state for one stage time. External time writes (scrub,
// frame step, load) land here so a paused state stops sounding immediately.
export function syncAudio(viewer: RendererKit, time: number | null = renderState.time): void {
  const now = time ?? stageState.stageInfo?.start_time_code ?? 0;
  audioManager?.update(now, audioPlaying(viewer));
}

export function setupAudio(viewer: RendererKit, group: THREE.Group): void {
  disposeAudioManager();
  audioRoot = group;
  audioIndex = indexScenePaths(group);
  audioManager = createAudioManager({
    getCamera: () => viewer.camera ?? null,
    getRoot: () => audioRoot,
    getIndex: () => audioIndex,
  });
  audioManager.setMasterVolume(playbackState.masterVolume / 100);
  audioManager.setMuted(playbackState.muted);
  audioManager.setSources(renderState.audioSources);
  syncAudio(viewer);
}
