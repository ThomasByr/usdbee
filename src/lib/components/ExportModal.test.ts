import { describe, expect, it } from "vitest";
import {
  ASPECT_RATIOS,
  RESOLUTION_TIERS,
  buildExportRequest,
  computeResolution,
  type ExportRequest,
} from "#lib/utils/exportOptions.js";

function request(overrides: Partial<Parameters<typeof buildExportRequest>[0]> = {}): ExportRequest {
  return buildExportRequest({
    format: "png",
    quality: 0.9,
    mp4Quality: 0.5,
    resolution: { width: 1920, height: 1080 },
    bgTransparent: true,
    hasAnimation: true,
    exportTime: 12,
    crop: false,
    exportStartTime: 0,
    exportEndTime: 100,
    loop: false,
    hasAudio: false,
    exportSound: true,
    ...overrides,
  });
}

describe("exportOptions", () => {
  it("sends default mp4 quality and loop metadata from the export request", () => {
    const detail = request({ format: "mp4" });
    expect(detail.quality).toBe(0.5);
    expect(detail.loop).toBe(false);
  });

  it("sends the mp4 quality slider and auto-replay checkbox values", () => {
    const detail = request({ format: "mp4", mp4Quality: 0.8, loop: true });
    expect(detail.quality).toBe(0.8);
    expect(detail.loop).toBe(true);
  });

  it("flows the export sound flag into the export request", () => {
    expect(request({ format: "mp4", hasAudio: true, exportSound: true }).exportSound).toBe(true);
    expect(request({ format: "mp4", hasAudio: true, exportSound: false }).exportSound).toBe(false);
    expect(request({ format: "mp4", hasAudio: false, exportSound: true }).exportSound).toBeUndefined();
    expect(request({ format: "png", hasAudio: true, exportSound: true }).exportSound).toBeUndefined();
  });

  it("sends the default 1920x1080 pair to the export start call", () => {
    const resolution = computeResolution(1080, "16:9");
    expect(resolution).toEqual({ width: 1920, height: 1080 });
    expect(request({ resolution }).resolution).toEqual({ width: 1920, height: 1080 });
  });

  it("computes width for every ratio at 1080p", () => {
    const expected: Array<[string, number]> = [
      ["1:1", 1080],
      ["5:4", 1350],
      ["4:3", 1440],
      ["16:10", 1728],
      ["16:9", 1920],
      ["2:1", 2160],
      ["24:9", 2880],
      ["32:9", 3840],
    ];
    expect(RESOLUTION_TIERS.map((tier) => tier.height)).toEqual([480, 720, 1080, 1440, 2160]);
    expect(ASPECT_RATIOS.map((ratio) => ratio.label)).toEqual(expected.map(([label]) => label));
    for (const [ratio, width] of expected) {
      expect(computeResolution(1080, ratio)).toEqual({ width, height: 1080 });
    }
  });

  it("updates the resolution for 1440p at 24:9", () => {
    expect(computeResolution(1440, "24:9")).toEqual({ width: 3840, height: 1440 });
  });

  it("rounds 480 at 32:9 to a 1707 width", () => {
    expect(computeResolution(480, "32:9")).toEqual({ width: 1707, height: 480 });
  });

  it("uses the same pair for jpg, png and mp4", () => {
    const resolution = computeResolution(1440, "1:1");
    expect(resolution).toEqual({ width: 1440, height: 1440 });
    for (const format of ["jpg", "png", "mp4"] as const) {
      const detail = request({ format, resolution });
      expect(detail.format).toBe(format);
      expect(detail.resolution).toEqual({ width: 1440, height: 1440 });
    }
  });
});
