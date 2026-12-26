import * as THREE from "three";
import { save } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { renderWithShadowUpdate } from "#lib/three/shadowMapUpdate.js";
import { encodeAudioBody, mixdownExportAudio } from "#lib/audio/exportMixdown.js";
import { renderState } from "#lib/render/renderState.svelte.js";
import { stageState } from "#lib/stage/stageState.svelte.js";
import { notificationStore } from "#lib/notifications/notificationStore.svelte.js";

class ExportCancelled extends Error {}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ExportCancelled("Export cancelled");
}

const ENCODE_FPS = 30;
const ENCODE_DIMENSION_STEP = 16;
const MIN_ENCODE_DIMENSION = 16;
const AUDIO_BATCH_FRAMES = 64;

// The rust encoder takes 16-pixel multiples (openh264 macroblocks) and rejects
// anything else; 1080 rounds down to 1072. Render, capture and encode all use
// the same rounded size so every frame matches the session dimensions.
function encodeDimension(value: number): number {
  return Math.max(MIN_ENCODE_DIMENSION, Math.floor(value / ENCODE_DIMENSION_STEP) * ENCODE_DIMENSION_STEP);
}

// Video frames: the drawing buffer is not preserved, so the copy must land in
// the render's task. A 2D canvas owns the copy, so the JPEG encode can be
// async and no base64 round-trip is needed.
async function captureJpeg(source: HTMLCanvasElement, scratch: HTMLCanvasElement): Promise<Uint8Array> {
  const ctx = scratch.getContext("2d");
  if (!ctx) throw new Error("2D canvas unavailable for frame capture");
  ctx.drawImage(source, 0, 0);
  const blob = await new Promise<Blob | null>((resolve) => scratch.toBlob(resolve, "image/jpeg", 0.95));
  if (!blob) throw new Error("Frame JPEG encoding failed");
  return new Uint8Array(await blob.arrayBuffer());
}

export interface ExportContext {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  animationDuration: number;
  animationProgress: number;
  // Task 6: playhead units advanced per real second (rust path: USD
  // time_codes_per_second — the only seconds->time-code conversion besides
  // viewport playback, spec §8).
  playbackRate?: number;
  // Steps the playhead (USD time codes on the rust path) to `t` before
  // each rendered frame; the viewport's setStageTime re-fetches animated
  // geometry. Absent = static export.
  onBeforeFrame?: (t: number) => void | Promise<void>;
  // Aborts an in-flight export (modal closed); the video branch aborts the
  // rust session and stops before the next frame.
  signal?: AbortSignal;
}

export interface ExportConfig {
  format: string;
  quality?: number;
  resolution: { width: number; height: number };
  bgTransparent?: boolean;
  timestamp?: number;
  mp4Crop?: { start: number; end: number };
  loop?: boolean;
  exportSound?: boolean;
}

export type ExportPhase = "render" | "export";

export interface ExportCallbacks {
  onProgress: (stage: string, percent: number, phase?: ExportPhase) => void;
  onComplete: () => void;
  onError: (msg: string) => void;
}

export async function runExport(
  context: ExportContext,
  config: ExportConfig,
  callbacks: ExportCallbacks,
): Promise<void> {
  const {
    renderer,
    scene,
    camera,
    animationDuration,
    animationProgress,
    playbackRate,
    onBeforeFrame,
    signal,
  } = context;
  const { format, quality, resolution, bgTransparent } = config;
  const { onProgress, onComplete, onError } = callbacks;

  const width = format === "mp4" ? encodeDimension(resolution.width) : resolution.width;
  const height = format === "mp4" ? encodeDimension(resolution.height) : resolution.height;

  // Save current state
  const oldSize = renderer.getSize(new THREE.Vector2());
  const oldPixelRatio = renderer.getPixelRatio();
  const oldAspect = camera.aspect;
  const oldClearAlpha = renderer.getClearAlpha();
  const oldClearColor = renderer.getClearColor(new THREE.Color());
  const oldStyleWidth = renderer.domElement.style.width;
  const oldStyleHeight = renderer.domElement.style.height;
  const oldDisplay = renderer.domElement.style.display;
  const oldSceneBackground = scene.background;

  // Apply export settings
  renderer.domElement.style.display = "none";
  // One exported pixel is one canvas pixel: the device ratio would otherwise
  // render (and encode) dpr² times the requested pixel count.
  renderer.setPixelRatio(1);
  renderer.setSize(width, height, false);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();

  if (format === "png" && bgTransparent) {
    renderer.setClearAlpha(0);
    scene.background = null;
  } else {
    renderer.setClearAlpha(1);
    if (!scene.background) {
      scene.background = new THREE.Color(oldClearColor);
    }
  }

  // The viewport loop is parked while the export modal is open, so the
  // export draws the per-pose shadow map itself.
  const drawFrame = () => renderWithShadowUpdate(renderer, scene, camera);

  try {
    if (format === "jpg" || format === "png") {
      if (config.timestamp !== undefined && onBeforeFrame) {
        await onBeforeFrame(config.timestamp);
      }
      drawFrame();

      const mimeType = format === "jpg" ? "image/jpeg" : "image/png";
      const blob = await new Promise<Blob | null>((resolve) =>
        renderer.domElement.toBlob(resolve, mimeType, format === "jpg" ? quality : undefined),
      );
      if (!blob) throw new Error("Image encoding failed");
      const array = new Uint8Array(await blob.arrayBuffer());

      const path = await save({
        filters: [
          {
            name: "Image",
            extensions: [format],
          },
        ],
      });
      throwIfAborted(signal);

      if (path) {
        await invoke("save_export_file", array, {
          headers: { "x-usdbee-path": encodeURIComponent(path) },
        });
      }
      onComplete();
    } else if (format === "mp4") {
      const path = await save({
        filters: [
          {
            name: "Video",
            extensions: ["mp4"],
          },
        ],
      });

      throwIfAborted(signal);

      if (!path) {
        onComplete();
      } else {
        onProgress("Preparing Video Engine...", 0, "render");

        const startTime = config.mp4Crop ? config.mp4Crop.start : 0;
        const endTime = config.mp4Crop ? config.mp4Crop.end : animationDuration || 2;
        const fps = ENCODE_FPS;
        // With a playhead driver the crop range is playhead units and the
        // rate converts frames to real-time seconds.
        const rate = onBeforeFrame && playbackRate ? playbackRate : 1;
        const totalFrames = Math.max(1, Math.ceil(((endTime - startTime) * fps) / rate));

        let sessionId: number | null = null;
        let finished = false;
        try {
          sessionId = await invoke<number>("video_encode_start", {
            width,
            height,
            fps,
            quality: config.quality ?? 0.5,
          });

          if (config.exportSound) {
            let uploadedFrames = 0;
            try {
              const info = stageState.stageInfo;
              const stageStart = info?.start_time_code ?? 0;
              const clock = {
                rangeStart: stageStart + startTime,
                rangeEnd: stageStart + endTime,
                tcps: info?.time_codes_per_second ?? playbackRate ?? 24,
                stageStart,
                stageEnd: info?.end_time_code ?? stageStart + endTime,
              };
              const track = await mixdownExportAudio(renderState.audioSources, clock);
              if (track && track.frames.length > 0) {
                let configSent = false;
                for (let i = 0; i < track.frames.length; i += AUDIO_BATCH_FRAMES) {
                  const batch = track.frames.slice(i, i + AUDIO_BATCH_FRAMES);
                  const body = encodeAudioBody(batch);
                  const headers: Record<string, string> = {
                    "x-usdbee-session": String(sessionId),
                  };
                  if (!configSent) {
                    headers["x-usdbee-audio"] = `${track.sampleRate}/${track.channels}/${track.bitrate}`;
                  }
                  await invoke("video_encode_audio", body, { headers });
                  uploadedFrames += batch.length;
                  configSent = true;
                }
              }
            } catch (e) {
              console.warn("usdbee: export audio upload failed:", e);
              notificationStore.push({
                kind: "warning",
                text:
                  uploadedFrames > 0
                    ? `Export audio truncated: ${e}`
                    : "Export sound skipped: the audio track could not be added.",
              });
            }
          }
          onProgress("Rendering Frames...", 0, "render");

          const scratch = document.createElement("canvas");
          scratch.width = width;
          scratch.height = height;

          for (let i = 0; i < totalFrames; i++) {
            throwIfAborted(signal);
            const t = startTime + (i * rate) / fps;
            if (onBeforeFrame) await onBeforeFrame(t);
            throwIfAborted(signal);
            drawFrame();

            // The awaited blob encode turns the event loop, so the Svelte UI
            // still updates without an extra per-frame timeout.
            const array = await captureJpeg(renderer.domElement, scratch);
            throwIfAborted(signal);

            await invoke("video_encode_frame", array, {
              headers: { "x-usdbee-session": String(sessionId) },
            });

            const pct = Math.floor(((i + 1) / totalFrames) * 100);
            onProgress("Rendering Frames...", pct, "render");
          }

          onProgress("Rendering Frames...", 100, "render");
          onProgress("Encoding MP4...", 100, "export");
          await invoke(
            "video_encode_finish",
            {},
            {
              headers: {
                "x-usdbee-session": String(sessionId),
                "x-usdbee-path": encodeURIComponent(path),
                "x-usdbee-loop": config.loop ? "1" : "0",
              },
            },
          );
          finished = true;

          onProgress("Saving File...", 100, "export");
          onComplete();
        } catch (e) {
          if (sessionId !== null && !finished) {
            try {
              await invoke(
                "video_encode_abort",
                {},
                {
                  headers: { "x-usdbee-session": String(sessionId) },
                },
              );
            } catch {}
          }
          throw e;
        }
      }
    }
  } catch (e: any) {
    if (!(e instanceof ExportCancelled)) onError(e.toString());
  } finally {
    // Restore
    renderer.setPixelRatio(oldPixelRatio);
    const canvasParent = renderer.domElement.parentElement;
    if (canvasParent) {
      renderer.setSize(canvasParent.clientWidth, canvasParent.clientHeight, false);
      camera.aspect = canvasParent.clientWidth / canvasParent.clientHeight;
    } else {
      renderer.setSize(oldSize.x, oldSize.y, false);
      camera.aspect = oldAspect;
    }
    camera.updateProjectionMatrix();
    renderer.setClearAlpha(oldClearAlpha);
    renderer.setClearColor(oldClearColor, oldClearAlpha);
    scene.background = oldSceneBackground;
    renderer.domElement.style.width = oldStyleWidth;
    renderer.domElement.style.height = oldStyleHeight;
    renderer.domElement.style.display = oldDisplay;

    if (onBeforeFrame) {
      await onBeforeFrame(animationProgress);
    }

    // The viewport loop is parked until the modal closes: put the restored
    // pose on the canvas now. A draw failure must not mask the export result.
    try {
      drawFrame();
    } catch {}
  }
}
