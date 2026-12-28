const NAMED_KEYS: Record<string, string> = { tab: "Tab", pageup: "Page Up", pagedown: "Page Down" };

function isMacPlatform(): boolean {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/.test(navigator.userAgent ?? "");
}

export function formatKeyName(key: string, mac: boolean = isMacPlatform()): string {
  if (key.startsWith("shift+")) return "Shift+" + formatKeyName(key.slice(6), mac);
  if (key.startsWith("mod+")) return (mac ? "Cmd+" : "Ctrl+") + formatKeyName(key.slice(4), mac);
  if (key === " ") return "Space";
  if (key === "control") return "Ctrl";
  if (key === "shift") return "Shift";
  if (key.startsWith("arrow")) return "Arrow " + key.charAt(5).toUpperCase() + key.slice(6);
  if (NAMED_KEYS[key]) return NAMED_KEYS[key];
  return key.charAt(0).toUpperCase() + key.slice(1);
}

export function formatBytes(bytes: number) {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + " " + sizes[i];
}

export const TEXTURE_PICKER_EXTENSIONS: string[] = ["png", "jpg", "jpeg", "webp", "tiff", "exr"];

export function isTexture(path: string) {
  return /\.(png|jpe?g|exr|tiff?)$/i.test(path);
}

export function isShaderAsset(path: string) {
  return /\.(mdl|mtlx)$/i.test(path);
}
