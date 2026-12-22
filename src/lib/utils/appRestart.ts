import { relaunch } from "@tauri-apps/plugin-process";

export const DEV_RESTART_HINT =
  "Development mode: self-restart stops the Vite dev server. Close usdbee and rerun npm run tauri dev to apply the change.";

export function isDevRuntime(env: { DEV?: boolean; MODE?: string } = import.meta.env): boolean {
  return env.DEV === true && env.MODE === "development";
}

export async function restartApp(env: { DEV?: boolean; MODE?: string } = import.meta.env): Promise<void> {
  // Dev relaunch exits the app and the CLI kills Vite, breaking lazy imports.
  if (isDevRuntime(env)) {
    throw new Error(DEV_RESTART_HINT);
  }
  await relaunch();
}
