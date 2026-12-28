const UNKNOWN = "Unknown";

interface DebugRendererInfo {
  UNMASKED_RENDERER_WEBGL?: number;
}

interface ContextLike {
  getExtension?: (name: string) => DebugRendererInfo | null;
  getParameter?: (parameter: number) => unknown;
}

// Browser renderer strings wrap the adapter name in ANGLE metadata; Settings
// shows just the adapter.
export function friendlyGpuName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return UNKNOWN;
  if (!trimmed.startsWith("ANGLE (") || !trimmed.includes(",")) return trimmed;
  const afterComma = trimmed.slice(trimmed.indexOf(",") + 1);
  const hexMarker = " (0x";
  const withoutHex = afterComma.includes(hexMarker)
    ? afterComma.slice(0, afterComma.indexOf(hexMarker))
    : afterComma;
  let cleaned = withoutHex.trim();
  if (!afterComma.includes(hexMarker)) {
    if (cleaned.endsWith(")")) cleaned = cleaned.slice(0, -1);
    const driverAt = cleaned.lastIndexOf(",");
    if (driverAt >= 0) cleaned = cleaned.slice(0, driverAt);
    cleaned = cleaned.trim();
  }
  return cleaned || trimmed;
}

export function gpuNameFromRenderer(renderer: unknown): string {
  try {
    const gl = (renderer as { getContext?: () => ContextLike | null } | null | undefined)?.getContext?.();
    if (typeof gl?.getExtension !== "function" || typeof gl.getParameter !== "function") return UNKNOWN;
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    if (!info || typeof info.UNMASKED_RENDERER_WEBGL !== "number") return UNKNOWN;
    const raw = gl.getParameter(info.UNMASKED_RENDERER_WEBGL);
    return typeof raw === "string" ? friendlyGpuName(raw) : UNKNOWN;
  } catch {
    return UNKNOWN;
  }
}
