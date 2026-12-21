// The GPU preference the backend read at startup, plus the preference the user
// picked. The running process keeps the switch it launched with, so a change
// needs a restart.

import { invoke } from "@tauri-apps/api/core";

export type GpuMode = "auto" | "high" | "low";

export interface GpuReport {
  supported: boolean;
  switchable: boolean;
  high_name: string | null;
  low_name: string | null;
  running_mode: GpuMode;
  stored_mode: GpuMode;
}

const MODES: GpuMode[] = ["auto", "high", "low"];

function isMode(value: unknown): value is GpuMode {
  return typeof value === "string" && (MODES as string[]).includes(value);
}

function isName(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isReport(value: unknown): value is GpuReport {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.supported === "boolean" &&
    typeof r.switchable === "boolean" &&
    isName(r.high_name) &&
    isName(r.low_name) &&
    isMode(r.running_mode) &&
    isMode(r.stored_mode)
  );
}

export const gpuState = $state({
  report: null as GpuReport | null,
  // What the config file holds: the mode the next launch applies.
  storedMode: null as GpuMode | null,
  pendingRestart: false,
});

// An unmocked or malformed status must not break the UI: everything degrades
// to "no report", which hides the GPU row.
export async function loadGpuStatus(): Promise<void> {
  try {
    const report = await invoke<unknown>("gpu_status");
    if (!isReport(report)) {
      gpuState.report = null;
      return;
    }
    gpuState.report = report;
    gpuState.storedMode = report.stored_mode;
    gpuState.pendingRestart = report.stored_mode !== report.running_mode;
  } catch {
    gpuState.report = null;
  }
}

export async function setGpuMode(mode: GpuMode): Promise<string | null> {
  try {
    await invoke("set_gpu_pref", { mode });
  } catch (error) {
    // The file never received this mode, so the stored mode and the hint stay
    // as they were.
    return String(error);
  }
  gpuState.storedMode = mode;
  gpuState.pendingRestart = mode !== gpuState.report?.running_mode;
  return null;
}
