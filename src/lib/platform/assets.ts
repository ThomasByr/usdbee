// Separate from commands.ts: partial core mocks only provide invoke.
import { convertFileSrc } from "@tauri-apps/api/core";

export function assetUrl(filePath: string): string {
  return convertFileSrc(filePath);
}
