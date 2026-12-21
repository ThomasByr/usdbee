import { describe, expect, it, vi } from "vitest";
import { friendlyGpuName, gpuNameFromRenderer } from "./gpuName";

describe("friendlyGpuName", () => {
  it("strips the ANGLE wrapper from an NVIDIA renderer string", () => {
    const raw =
      "ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Laptop GPU (0x000028E0) Direct3D11 vs_5_0 ps_5_0, D3D11)";
    expect(friendlyGpuName(raw)).toBe("NVIDIA GeForce RTX 4060 Laptop GPU");
  });

  it("strips the ANGLE wrapper from an Intel renderer string", () => {
    const raw = "ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x0000A7A0) Direct3D11 vs_5_0 ps_5_0, D3D11)";
    expect(friendlyGpuName(raw)).toBe("Intel(R) Iris(R) Xe Graphics");
  });

  it("leaves a non-ANGLE renderer string unchanged", () => {
    expect(friendlyGpuName("Mesa Intel(R) UHD Graphics")).toBe("Mesa Intel(R) UHD Graphics");
  });

  it("returns Unknown for empty or whitespace input", () => {
    expect(friendlyGpuName("")).toBe("Unknown");
    expect(friendlyGpuName("   ")).toBe("Unknown");
  });
});

describe("gpuNameFromRenderer", () => {
  it("returns Unknown without a renderer", () => {
    expect(gpuNameFromRenderer(null)).toBe("Unknown");
  });

  it("returns Unknown when the debug renderer extension is missing", () => {
    const gl = {
      getExtension: vi.fn(() => null),
      getParameter: vi.fn(),
    };
    const renderer = { getContext: () => gl };
    expect(gpuNameFromRenderer(renderer)).toBe("Unknown");
  });

  it("returns the friendly name for the unmasked renderer", () => {
    const raw =
      "ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Laptop GPU (0x000028E0) Direct3D11 vs_5_0 ps_5_0, D3D11)";
    const gl = {
      getExtension: vi.fn(() => ({ UNMASKED_RENDERER_WEBGL: 0x9246 })),
      getParameter: vi.fn(() => raw),
    };
    const renderer = { getContext: () => gl };
    expect(gpuNameFromRenderer(renderer)).toBe("NVIDIA GeForce RTX 4060 Laptop GPU");
  });
});
