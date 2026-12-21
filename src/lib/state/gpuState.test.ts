// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockedInvoke = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({ invoke: mockedInvoke }));

import type { GpuReport } from "./gpuState.svelte";

type GpuModule = typeof import("./gpuState.svelte");

let mod: GpuModule;
let gpuState: GpuModule["gpuState"];

function report(overrides: Partial<GpuReport> = {}): GpuReport {
  return {
    supported: true,
    switchable: true,
    high_name: "NVIDIA GeForce RTX 4060 Laptop GPU",
    low_name: "Intel(R) Iris(R) Xe Graphics",
    running_mode: "high",
    stored_mode: "high",
    ...overrides,
  };
}

beforeEach(async () => {
  mockedInvoke.mockReset();
  vi.resetModules();
  mod = await import("./gpuState.svelte");
  gpuState = mod.gpuState;
});

describe("gpuState", () => {
  it("stores the report from gpu_status", async () => {
    const stored = report({ stored_mode: "low", running_mode: "high" });
    mockedInvoke.mockResolvedValueOnce(stored);

    await mod.loadGpuStatus();

    expect(mockedInvoke).toHaveBeenCalledWith("gpu_status");
    expect(gpuState.report).toEqual(stored);
    expect(gpuState.storedMode).toBe("low");
    expect(gpuState.pendingRestart).toBe(true);
  });

  it("clears the pending hint when stored matches the running mode", async () => {
    mockedInvoke.mockResolvedValueOnce(report({ stored_mode: "high", running_mode: "high" }));

    await mod.loadGpuStatus();

    expect(gpuState.pendingRestart).toBe(false);
  });

  it("degrades to no report for invalid, undefined or rejected status", async () => {
    gpuState.report = report();
    mockedInvoke.mockResolvedValueOnce(undefined);
    await expect(mod.loadGpuStatus()).resolves.toBeUndefined();
    expect(gpuState.report).toBeNull();

    mockedInvoke.mockResolvedValueOnce({ supported: true });
    await expect(mod.loadGpuStatus()).resolves.toBeUndefined();
    expect(gpuState.report).toBeNull();

    mockedInvoke.mockRejectedValueOnce("no backend");
    await expect(mod.loadGpuStatus()).resolves.toBeUndefined();
    expect(gpuState.report).toBeNull();
  });

  it("saves a mode and marks a restart pending when it differs from the running one", async () => {
    mockedInvoke.mockResolvedValueOnce(report({ running_mode: "high", stored_mode: "high" }));
    await mod.loadGpuStatus();
    mockedInvoke.mockResolvedValueOnce(undefined);

    expect(await mod.setGpuMode("low")).toBeNull();

    expect(mockedInvoke).toHaveBeenLastCalledWith("set_gpu_pref", { mode: "low" });
    expect(gpuState.storedMode).toBe("low");
    expect(gpuState.pendingRestart).toBe(true);
    expect(gpuState.report?.running_mode).toBe("high");
  });

  it("selecting the running mode clears the restart hint", async () => {
    mockedInvoke.mockResolvedValueOnce(report({ running_mode: "high", stored_mode: "high" }));
    await mod.loadGpuStatus();
    mockedInvoke.mockResolvedValueOnce(undefined);
    await mod.setGpuMode("low");
    expect(gpuState.pendingRestart).toBe(true);

    mockedInvoke.mockResolvedValueOnce(undefined);

    expect(await mod.setGpuMode("high")).toBeNull();
    expect(gpuState.pendingRestart).toBe(false);
  });

  it("a rejected save returns the error text and leaves the state alone", async () => {
    mockedInvoke.mockResolvedValueOnce(report({ running_mode: "high", stored_mode: "low" }));
    await mod.loadGpuStatus();
    mockedInvoke.mockRejectedValueOnce("disk full");

    expect(await mod.setGpuMode("high")).toBe("disk full");

    expect(gpuState.storedMode).toBe("low");
    expect(gpuState.pendingRestart).toBe(true);
  });
});
