import * as THREE from "three";
import { save } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { renderWithShadowUpdate } from "#lib/three/shadowMapUpdate.js";
import { encodeAudioBody, mixdownExportAudio } from "#lib/audio/exportMixdown.js";
import {
  clearExportPoseBuffer,
  currentExportPoseEpoch,
  primeExportPoseBatch,
  renderState,
} from "#lib/render/renderState.svelte.js";
import { POSE_PREFETCH } from "#lib/render/posePrefetch.js";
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
const CAPTURE_JPEG_QUALITY = 0.85;
// Prime the next pose window when this many frames remain in the current one:
// the batch latency then hides behind their capture and encode work.
const POSE_WINDOW_LEAD_FRAMES = 2;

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
  const blob = await new Promise<Blob | null>((resolve) =>
    scratch.toBlob(resolve, "image/jpeg", CAPTURE_JPEG_QUALITY),
  );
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
  // Dev bridge probe: write straight here instead of opening the save dialog.
  outPath?: string;
  fps?: number;
}

// Where one mp4 run spent its wall time: the accumulator the dev bridge reads
// to measure export speed.
export interface ExportStats {
  frames: number;
  fps: number;
  width: number;
  height: number;
  poseMs: number;
  drawMs: number;
  captureMs: number;
  bytes: number;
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
): Promise<ExportStats> {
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
  const stats: ExportStats = {
    frames: 0,
    fps: 0,
    width,
    height,
    poseMs: 0,
    drawMs: 0,
    captureMs: 0,
    bytes: 0,
  };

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
  let exportPoseDone = false;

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
      const path =
        config.outPath ??
        (await save({
          filters: [
            {
              name: "Video",
              extensions: ["mp4"],
            },
          ],
        }));

      throwIfAborted(signal);

      if (!path) {
        onComplete();
      } else {
        onProgress("Preparing Video Engine...", 0, "render");

        const startTime = config.mp4Crop ? config.mp4Crop.start : 0;
        const endTime = config.mp4Crop ? config.mp4Crop.end : animationDuration || 2;
        const fps = config.fps ?? ENCODE_FPS;
        stats.fps = fps;
        // With a playhead driver the crop range is playhead units and the
        // rate converts frames to real-time seconds.
        const rate = onBeforeFrame && playbackRate ? playbackRate : 1;
        const totalFrames = Math.max(1, Math.ceil(((endTime - startTime) * fps) / rate));

        let sessionId: number | null = null;
        let finished = false;
        let pendingEncode: Promise<void> | null = null;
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

          const info = stageState.stageInfo;
          const stageStart = info?.start_time_code ?? 0;
          const stageEnd = info?.end_time_code ?? Infinity;
          const frameTime = (index: number) => startTime + (index * rate) / fps;
          // Export-owned pose windows: one batch invoke per POSE_PREFETCH
          // frames, primed for the absolute times onBeforeFrame steps to.
          // Out-of-stage times would make the backend omit frames and the
          // split reject the whole window, so they are filtered here. A failed
          // or malformed window is swallowed; the frame's setStageTime then
          // falls back to its per-pose fetch. The epoch is captured at issue so
          // a window landing after an edit cleared the buffer is dropped.
          const primeWindow = (from: number): Promise<void> => {
            const count = Math.min(POSE_PREFETCH, totalFrames - from);
            const times: number[] = [];
            for (let slot = 0; slot < count; slot++) {
              const time = stageStart + frameTime(from + slot);
              if (time >= stageStart && time <= stageEnd) times.push(time);
            }
            if (times.length === 0) return Promise.resolve();
            const epoch = currentExportPoseEpoch();
            return (async () => {
              try {
                const payload = await invoke<ArrayBuffer>("get_animated_pose_batch", {
                  stageId: stageState.activeStageId,
                  times,
                });
                if (exportPoseDone || signal?.aborted) return;
                primeExportPoseBatch(times, payload, epoch);
              } catch (e) {
                console.warn("usdbee: export pose batch failed; stepping one pose at a time:", e);
              }
            })();
          };

          let windowPromise: Promise<void> | null = null;
          let windowPromiseFrom = 0;
          let windowEnd = 0;
          if (onBeforeFrame) {
            windowEnd = Math.min(POSE_PREFETCH, totalFrames);
            windowPromise = primeWindow(0);
          }

          for (let i = 0; i < totalFrames; i++) {
            throwIfAborted(signal);
            if (onBeforeFrame) {
              // Only wait when the frame enters the pending window: frames
              // still covered by the current buffer keep rendering while the
              // next window's batch is in flight.
              if (windowPromise && i >= windowPromiseFrom) {
                const priming = windowPromise;
                windowPromise = null;
                await priming;
              }
              throwIfAborted(signal);
              const poseStartedAt = performance.now();
              await onBeforeFrame(frameTime(i));
              stats.poseMs += performance.now() - poseStartedAt;
              throwIfAborted(signal);
            }
            const drawStartedAt = performance.now();
            drawFrame();
            stats.drawMs += performance.now() - drawStartedAt;

            // The awaits below turn the event loop, so the Svelte UI still
            // updates without an extra per-frame timeout.
            const captureStartedAt = performance.now();
            const capture = captureJpeg(renderer.domElement, scratch);
            // Launch the next window a couple of frames before this one runs
            // out, so its batch latency hides behind the remaining frames'
            // capture and encode work.
            if (onBeforeFrame && windowEnd < totalFrames && windowEnd - (i + 1) <= POSE_WINDOW_LEAD_FRAMES) {
              const nextFrom = windowEnd;
              windowEnd = Math.min(nextFrom + POSE_PREFETCH, totalFrames);
              windowPromiseFrom = nextFrom;
              windowPromise = primeWindow(nextFrom);
            }
            const array = await capture;
            stats.captureMs += performance.now() - captureStartedAt;
            stats.frames++;
            throwIfAborted(signal);

            // The previous frame's encode must settle before the next invoke:
            // the encoder sees frames in order. It overlaps this frame's pose
            // step, draw and capture in the meantime.
            if (pendingEncode) {
              const encoding = pendingEncode;
              pendingEncode = null;
              const encodeStartedAt = performance.now();
              await encoding;
              stats.captureMs += performance.now() - encodeStartedAt;
              throwIfAborted(signal);
            }

            const pct = Math.floor(((i + 1) / totalFrames) * 100);
            const encoding = invoke("video_encode_frame", array, {
              headers: { "x-usdbee-session": String(sessionId) },
            }).then(() => {
              onProgress("Rendering Frames...", pct, "render");
            });
            // A later throw must not surface this rejection as unhandled.
            encoding.catch(() => {});
            pendingEncode = encoding;
          }
          if (pendingEncode) {
            const encodeStartedAt = performance.now();
            await pendingEncode;
            stats.captureMs += performance.now() - encodeStartedAt;
          }

          onProgress("Rendering Frames...", 100, "render");
          onProgress("Encoding MP4...", 100, "export");
          stats.bytes = await invoke<number>(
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
          let failure = e;
          if (pendingEncode) {
            const encoding = pendingEncode;
            pendingEncode = null;
            try {
              await encoding;
            } catch (encodeError) {
              // A frame encode failure outranks an abort that raced it.
              failure = encodeError;
            }
          }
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
          throw failure;
        }
      }
    }
  } catch (e: any) {
    if (!(e instanceof ExportCancelled)) onError(e.toString());
  } finally {
    exportPoseDone = true;
    clearExportPoseBuffer();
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
  return stats;
}
