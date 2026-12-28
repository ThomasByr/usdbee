export const RESOLUTION_TIERS = [
  { label: "480p", height: 480 },
  { label: "720p", height: 720 },
  { label: "1080p", height: 1080 },
  { label: "1440p", height: 1440 },
  { label: "2160p", height: 2160 },
];

export const ASPECT_RATIOS = [
  { label: "1:1", num: 1, den: 1 },
  { label: "5:4", num: 5, den: 4 },
  { label: "4:3", num: 4, den: 3 },
  { label: "16:10", num: 16, den: 10 },
  { label: "16:9", num: 16, den: 9 },
  { label: "2:1", num: 2, den: 1 },
  { label: "24:9", num: 24, den: 9 },
  { label: "32:9", num: 32, den: 9 },
];

export interface Resolution {
  width: number;
  height: number;
}

export function computeResolution(vertical: number, aspect: string): Resolution {
  const ratio = ASPECT_RATIOS.find((r) => r.label === aspect) ?? { num: 16, den: 9 };
  return {
    width: Math.round((vertical * ratio.num) / ratio.den),
    height: vertical,
  };
}

export interface ExportRequest {
  format: "jpg" | "png" | "mp4";
  quality: number | undefined;
  resolution: { width: number; height: number };
  bgTransparent: boolean;
  timestamp: number | undefined;
  mp4Crop: { start: number; end: number } | undefined;
  loop: boolean | undefined;
  exportSound: boolean | undefined;
}

export interface ExportOptions {
  format: "jpg" | "png" | "mp4";
  quality: number;
  mp4Quality: number;
  resolution: Resolution;
  bgTransparent: boolean;
  hasAnimation: boolean;
  exportTime: number;
  crop: boolean;
  exportStartTime: number;
  exportEndTime: number;
  loop: boolean;
  hasAudio: boolean;
  exportSound: boolean;
}

export function buildExportRequest(options: ExportOptions): ExportRequest {
  const {
    format,
    quality,
    mp4Quality,
    resolution,
    bgTransparent,
    hasAnimation,
    exportTime,
    crop,
    exportStartTime,
    exportEndTime,
    loop,
    hasAudio,
    exportSound,
  } = options;
  return {
    format,
    quality: format === "jpg" ? quality : format === "mp4" ? mp4Quality : undefined,
    resolution: { width: resolution.width, height: resolution.height },
    bgTransparent: format === "png" && bgTransparent,
    timestamp: (format === "jpg" || format === "png") && hasAnimation ? exportTime : undefined,
    mp4Crop: format === "mp4" && crop ? { start: exportStartTime, end: exportEndTime } : undefined,
    loop: format === "mp4" ? loop : undefined,
    exportSound: format === "mp4" && hasAudio ? exportSound : undefined,
  };
}
