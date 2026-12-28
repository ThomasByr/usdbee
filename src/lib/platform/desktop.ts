// Tauri desktop shell APIs re-exported so call sites and vi.mock factories stay unchanged.
export { getCurrentWindow } from "@tauri-apps/api/window";
export { open, save } from "@tauri-apps/plugin-dialog";
export { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
export { relaunch } from "@tauri-apps/plugin-process";
export { getVersion } from "@tauri-apps/api/app";
export { check } from "@tauri-apps/plugin-updater";
export type { Update } from "@tauri-apps/plugin-updater";
