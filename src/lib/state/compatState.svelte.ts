// The WebKitGTK/NVIDIA fence-leak decision the backend made at startup, plus
// the preference the user picked. Only the file changes: the running web
// process already read the variable, so a new mode needs a restart.

import { compatStatus, setCompatPref } from "#lib/platform/commands.js";

export type CompatMode = "auto" | "on" | "off";

export interface CompatReport {
  mode: CompatMode;
  applied: boolean;
  forced: boolean;
  reason: string;
  distro_label: string | null;
  nvidia_version: string | null;
  webkit_version: string;
  x11: boolean;
  debian_family: boolean;
}

const BANNER_KEY = "usdbee_compat_banner";

// Private mode and disabled storage throw on access: the banner then stays on.
function readBannerEnabled(): boolean {
  try {
    return localStorage.getItem(BANNER_KEY) !== "0";
  } catch (e) {
    console.warn("Failed to read the compat banner preference", e);
    return true;
  }
}

export const compatState = $state({
  report: null as CompatReport | null,
  // What the config file holds: the mode the next launch applies. Equal to the
  // report right after a load, and different from it after a save.
  storedMode: null as CompatMode | null,
  dismissed: false,
  pendingRestart: false,
  // The persistent half of the notice: hiding it this way survives a restart.
  bannerEnabled: readBannerEnabled(),
});

// A rejected status must not disturb the UI: everything degrades to "no
// report", which hides the banner and the details row.
export async function loadCompatReport(): Promise<void> {
  try {
    compatState.report = await compatStatus<CompatReport>();
    // Only seed an unknown mode: a remount after a save must not replace what
    // the file now holds with the mode the running process started with.
    compatState.storedMode ??= compatState.report.mode;
  } catch {
    compatState.report = null;
  }
}

export async function setCompatMode(mode: CompatMode): Promise<string | null> {
  try {
    await setCompatPref(mode);
  } catch (error) {
    // The file never received this mode, so the stored mode and the hint stay
    // as they were.
    return String(error);
  }
  compatState.storedMode = mode;
  // The hint follows the stored mode, not the report: the process keeps what
  // it started with until the next launch.
  compatState.pendingRestart = mode !== compatState.report?.mode;
  return null;
}

export function dismissCompatNotice(): void {
  compatState.dismissed = true;
}

export function setBannerEnabled(enabled: boolean): void {
  compatState.bannerEnabled = enabled;
  try {
    localStorage.setItem(BANNER_KEY, enabled ? "1" : "0");
  } catch (e) {
    console.warn("Failed to persist the compat banner preference", e);
  }
}

// Pure so the components and the tests can call it with any report.
export function compatNoticeVisible(
  report: CompatReport | null,
  dismissed: boolean,
  bannerEnabled: boolean,
): boolean {
  return report !== null && report.applied && report.mode === "auto" && !dismissed && bannerEnabled;
}
