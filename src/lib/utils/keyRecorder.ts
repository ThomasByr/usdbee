import { keyToken } from "./keys";

// Modifier presses are bindings of their own (camera down is "shift").
export const MODIFIERS = ["shift", "control", "alt", "meta", "altgraph", "capslock"];

export interface KeyCaptureState {
  recording: boolean;
  pending: string | null;
}

export interface KeyCaptureEvent {
  type: string;
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}

export interface KeyCaptureStep {
  state: KeyCaptureState;
  binding: string | null;
  handled: boolean;
}

export function toBinding(e: KeyboardEvent): string {
  const key = keyToken(e);
  const mod = e.ctrlKey || e.metaKey ? "mod+" : "";
  // A named key is unambiguous, so shift belongs in its binding: Ctrl+Tab and
  // Ctrl+Shift+Tab are different actions. A printable key drops it, so
  // Ctrl+Shift+P records mod+p and Shift+1 on a French layout records 1.
  const named = key.length > 1 || key === " ";
  const shift = e.shiftKey && named && !MODIFIERS.includes(key) ? "shift+" : "";
  return `${mod}${shift}${key}`;
}

// A binding string cannot carry alt next to another key, and matchesBinding
// rejects alt-held presses, so such a chord is dropped and recording
// continues rather than recording the plain key (Alt+G would fire on G).
// Shift-held captures are fine: a single-key binding ignores shiftKey, so
// Shift+1 on a French layout records "1" — the key that gets pressed.
export function unbindable(e: KeyboardEvent): boolean {
  if (MODIFIERS.includes(e.key.toLowerCase())) return false;
  return e.altKey;
}

export function stepKeyCapture(state: KeyCaptureState, event: KeyCaptureEvent): KeyCaptureStep {
  if (!state.recording) return { state, binding: null, handled: false };
  if (event.type === "keyup") {
    if (event.key.toLowerCase() !== state.pending) return { state, binding: null, handled: false };
    return {
      state: { recording: false, pending: state.pending },
      binding: state.pending,
      handled: false,
    };
  }
  const key = event.key.toLowerCase();
  // A modifier press alone is a binding of its own, but only once it is
  // released: recording it here would end the capture before a chord key
  // such as P in Ctrl+P arrives.
  if (event.key === "Escape") {
    return { state: { recording: false, pending: state.pending }, binding: null, handled: true };
  }
  if (MODIFIERS.includes(key)) {
    return { state: { recording: true, pending: key }, binding: null, handled: true };
  }
  if (unbindable(event as KeyboardEvent)) return { state, binding: null, handled: true };
  return {
    state: { recording: false, pending: state.pending },
    binding: toBinding(event as KeyboardEvent),
    handled: true,
  };
}
