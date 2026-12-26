// The page's export wiring, in one place: the Export modal and the dev bridge
// command both build their runExport context here, so a measured export runs
// the same playhead stepping the GUI does.
import type * as THREE from "three";
import { renderState, toAbsoluteTime } from "#lib/render/renderState.svelte.js";
import { stageState } from "#lib/stage/stageState.svelte.js";
import type { ExportContext } from "./VideoExporter.js";

export interface ExportSource {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.Camera;
  animationDuration: number;
  animationProgress: number;
}

export function exportContext(source: ExportSource): ExportContext {
  return {
    renderer: source.renderer,
    scene: source.scene,
    // The viewer camera is the page's PerspectiveCamera; the exporter drives
    // its aspect and projection.
    camera: source.camera as THREE.PerspectiveCamera,
    animationDuration: source.animationDuration,
    animationProgress: source.animationProgress,
    // The exporter steps USD time codes: the rate is time_codes_per_second
    // and each frame re-fetches animated geometry through setStageTime.
    playbackRate: stageState.stageInfo?.time_codes_per_second ?? 24,
    onBeforeFrame: (t: number) =>
      renderState.setStageTime(toAbsoluteTime(t, stageState.stageInfo?.start_time_code ?? 0)),
  };
}
