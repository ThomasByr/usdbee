export function formatGizmoErrorChip(
  error: string | null,
  maxLen = 64,
): { text: string; title: string } | null {
  if (!error) return null;
  if (error.length > maxLen) return { text: error.slice(0, maxLen - 1) + "…", title: error };
  return { text: error, title: error };
}

export function shouldApplyGizmoModeShortcut(hasSelection: boolean, gateAttachable: boolean): boolean {
  return !hasSelection || gateAttachable;
}
