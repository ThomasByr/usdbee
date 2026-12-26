import { convertFileSrc } from "@tauri-apps/api/core";
import { notificationStore } from "../notifications/notificationStore.svelte";
import type { AudioSourceInfo } from "../stage/types";
import { exportAudioSegments, type ExportWindow } from "./exportAudioSegments";

export interface ExportedAudioFrame {
  bytes: Uint8Array;
  samples: number;
}

export interface ExportedAudioTrack {
  frames: ExportedAudioFrame[];
  sampleRate: 48000;
  channels: 2;
  bitrate: 192000;
}

const SAMPLE_RATE = 48000;
const CHANNELS = 2;
const BITRATE = 192000;
const SLICE_FRAMES = 1024;
const ENCODER_CONFIG: AudioEncoderConfig = {
  codec: "mp4a.40.2",
  sampleRate: SAMPLE_RATE,
  numberOfChannels: CHANNELS,
  bitrate: BITRATE,
};

function warn(text: string): void {
  notificationStore.push({ kind: "warning", text });
}

export function encodeAudioBody(frames: ExportedAudioFrame[]): Uint8Array {
  let size = 4;
  for (const frame of frames) size += 8 + frame.bytes.length;
  const body = new Uint8Array(size);
  const view = new DataView(body.buffer);
  view.setUint32(0, frames.length, false);
  let offset = 4;
  for (const frame of frames) {
    view.setUint32(offset, frame.bytes.length, false);
    view.setUint32(offset + 4, frame.samples, false);
    body.set(frame.bytes, offset + 8);
    offset += 8 + frame.bytes.length;
  }
  return body;
}

async function encoderSupported(): Promise<boolean> {
  if (typeof AudioEncoder === "undefined") return false;
  try {
    const support = await AudioEncoder.isConfigSupported(ENCODER_CONFIG);
    return support.supported === true;
  } catch {
    return false;
  }
}

interface DecodedSource {
  info: AudioSourceInfo;
  buffer: AudioBuffer;
}

async function decodeSources(sources: AudioSourceInfo[]): Promise<DecodedSource[]> {
  const decodeContext = new OfflineAudioContext(CHANNELS, 1, SAMPLE_RATE);
  const decoded: DecodedSource[] = [];
  for (const info of sources) {
    if (info.file_path === null) continue;
    try {
      const response = await fetch(convertFileSrc(info.file_path));
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = await response.arrayBuffer();
      const buffer = await decodeContext.decodeAudioData(bytes);
      decoded.push({ info, buffer });
    } catch (error) {
      console.warn(`usdbee: export audio decode failed for ${info.name}; skipping it:`, error);
      warn(`Export sound skipped "${info.name}": the audio file could not be decoded.`);
    }
  }
  return decoded;
}

function scheduleSource(ctx: OfflineAudioContext, decoded: DecodedSource, clock: ExportWindow): boolean {
  const { info, buffer } = decoded;
  const segments = exportAudioSegments(info, clock, buffer.duration);
  if (segments.length === 0) return false;
  const gain = ctx.createGain();
  gain.gain.value = Math.max(0, info.gain);
  gain.connect(ctx.destination);
  for (const segment of segments) {
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    if (segment.loops) {
      source.loop = true;
      source.loopStart = 0;
      source.loopEnd = buffer.duration;
    }
    source.connect(gain);
    source.start(segment.at, segment.offset);
    source.stop(segment.until);
  }
  return true;
}

async function encodeRendered(rendered: AudioBuffer): Promise<ExportedAudioTrack | null> {
  const frames: ExportedAudioFrame[] = [];
  let failure: unknown = null;
  const encoder = new AudioEncoder({
    output: (chunk) => {
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes);
      const samples = Math.round(((chunk.duration ?? 0) * SAMPLE_RATE) / 1e6);
      // Encoders may emit null/zero-duration chunks; the Rust parser rejects samples === 0.
      if (samples === 0) return;
      frames.push({ bytes, samples });
    },
    error: (error) => {
      failure = error;
    },
  });
  encoder.configure(ENCODER_CONFIG);

  const channels = [rendered.getChannelData(0), rendered.getChannelData(1)];
  for (let start = 0; start < rendered.length; start += SLICE_FRAMES) {
    const count = Math.min(SLICE_FRAMES, rendered.length - start);
    const data = new Float32Array(count * CHANNELS);
    for (let channel = 0; channel < CHANNELS; channel += 1) {
      data.set(channels[channel].subarray(start, start + count), channel * count);
    }
    const audio = new AudioData({
      format: "f32-planar",
      sampleRate: SAMPLE_RATE,
      numberOfFrames: count,
      numberOfChannels: CHANNELS,
      timestamp: Math.round((start * 1e6) / SAMPLE_RATE),
      data,
    });
    encoder.encode(audio);
    audio.close();
  }
  await encoder.flush();
  encoder.close();

  if (failure !== null) throw failure;
  if (frames.length === 0) return null;
  return { frames, sampleRate: SAMPLE_RATE, channels: CHANNELS, bitrate: BITRATE };
}

export async function mixdownExportAudio(
  sources: AudioSourceInfo[],
  clock: ExportWindow,
): Promise<ExportedAudioTrack | null> {
  try {
    if (!(await encoderSupported())) {
      warn("Export sound skipped: AAC encoding is not supported on this system.");
      return null;
    }

    const usable = sources.filter((source) => source.file_path !== null);
    if (usable.length === 0) {
      warn("Export sound skipped: the stage has no audio sources.");
      return null;
    }

    const rangeSeconds = (clock.rangeEnd - clock.rangeStart) / clock.tcps;
    if (!(clock.tcps > 0) || !(rangeSeconds > 0)) {
      warn("Export sound skipped: the export range has no duration.");
      return null;
    }

    const decoded = await decodeSources(usable);
    if (decoded.length === 0) return null;

    const frameCount = Math.ceil(rangeSeconds * SAMPLE_RATE);
    const ctx = new OfflineAudioContext(CHANNELS, frameCount, SAMPLE_RATE);
    let scheduled = false;
    for (const entry of decoded) {
      if (scheduleSource(ctx, entry, clock)) scheduled = true;
    }
    if (!scheduled) {
      warn("Export sound skipped: no audio is audible in the export range.");
      return null;
    }

    const rendered = await ctx.startRendering();
    const track = await encodeRendered(rendered);
    if (track === null) {
      warn("Export sound skipped: the AAC encoder produced no audio.");
      return null;
    }
    return track;
  } catch (error) {
    console.warn("usdbee: export audio mixdown failed:", error);
    warn("Export sound skipped: the audio mixdown failed.");
    return null;
  }
}
