// The app-wide notice channel: every producer pushes {kind, text}; the store
// owns the toasts, the session history and the lifetimes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  COALESCE_MS,
  INFO_LIFETIME_MS,
  MAX_HISTORY,
  MAX_TOASTS,
  WARNING_LIFETIME_MS,
  notificationStore,
} from "./notificationStore.svelte";

beforeEach(() => {
  vi.useFakeTimers();
  notificationStore.clearAll();
});

afterEach(() => {
  notificationStore.clearAll();
  vi.useRealTimers();
});

function texts(): string[] {
  return notificationStore.toasts.map((notice) => notice.text);
}

function historyTexts(): string[] {
  return notificationStore.history.map((notice) => notice.text);
}

describe("notificationStore", () => {
  it("appends to both lists with the producer's text untouched", () => {
    notificationStore.push({ kind: "info", text: "6 MaterialX materials approximated (noise): M_A" });

    expect(texts()).toEqual(["6 MaterialX materials approximated (noise): M_A"]);
    expect(historyTexts()).toEqual(["6 MaterialX materials approximated (noise): M_A"]);
    expect(notificationStore.toasts[0].kind).toBe("info");
    expect(notificationStore.toasts[0].count).toBe(1);
    expect(notificationStore.bellCount).toBe(1);
  });

  it("keeps the newest notice first", () => {
    notificationStore.push({ kind: "info", text: "first" });
    notificationStore.push({ kind: "warning", text: "second" });

    expect(texts()).toEqual(["second", "first"]);
    expect(historyTexts()).toEqual(["second", "first"]);
  });

  it("fades an info toast and keeps it in the history", () => {
    notificationStore.push({ kind: "info", text: "a limit the open survived" });

    vi.advanceTimersByTime(INFO_LIFETIME_MS - 1);
    expect(texts()).toHaveLength(1);

    vi.advanceTimersByTime(1);
    expect(texts()).toEqual([]);
    expect(historyTexts()).toEqual(["a limit the open survived"]);
  });

  it("keeps a warning on screen longer than an info", () => {
    notificationStore.push({ kind: "warning", text: "a document could not be read" });

    vi.advanceTimersByTime(INFO_LIFETIME_MS);
    expect(texts()).toHaveLength(1);

    vi.advanceTimersByTime(WARNING_LIFETIME_MS - INFO_LIFETIME_MS);
    expect(texts()).toEqual([]);
    expect(historyTexts()).toEqual(["a document could not be read"]);
  });

  it("never auto-dismisses an error", () => {
    notificationStore.push({ kind: "error", text: "Error in </Assets/Leg>" });

    vi.advanceTimersByTime(10 * WARNING_LIFETIME_MS);
    expect(texts()).toEqual(["Error in </Assets/Leg>"]);
    expect(notificationStore.bellCount).toBe(1);
  });

  it("shows at most three toasts and pushes the oldest into the history only", () => {
    for (const text of ["a", "b", "c", "d"]) {
      notificationStore.push({ kind: "error", text });
    }

    expect(MAX_TOASTS).toBe(3);
    expect(texts()).toEqual(["d", "c", "b"]);
    expect(historyTexts()).toEqual(["d", "c", "b", "a"]);
  });

  it("pauses the lifetime while the pointer is over the toast and resumes on leave", () => {
    notificationStore.push({ kind: "info", text: "hovered" });
    const id = notificationStore.toasts[0].id;

    notificationStore.pause(id);
    vi.advanceTimersByTime(10 * INFO_LIFETIME_MS);
    expect(texts()).toEqual(["hovered"]);

    notificationStore.resume(id);
    vi.advanceTimersByTime(INFO_LIFETIME_MS);
    expect(texts()).toEqual([]);
  });

  it("does not arm a timer for an error on resume", () => {
    notificationStore.push({ kind: "error", text: "sticky" });
    const id = notificationStore.toasts[0].id;

    notificationStore.pause(id);
    notificationStore.resume(id);
    vi.advanceTimersByTime(10 * WARNING_LIFETIME_MS);

    expect(texts()).toEqual(["sticky"]);
  });

  it("dismisses one notice from both lists", () => {
    notificationStore.push({ kind: "info", text: "keep" });
    notificationStore.push({ kind: "error", text: "drop" });
    const id = notificationStore.toasts[0].id;

    notificationStore.dismiss(id);

    expect(texts()).toEqual(["keep"]);
    expect(historyTexts()).toEqual(["keep"]);
    expect(notificationStore.bellCount).toBe(1);
  });

  it("dismisses a notice that already faded out of the history", () => {
    notificationStore.push({ kind: "info", text: "gone from the screen" });
    const id = notificationStore.toasts[0].id;
    vi.advanceTimersByTime(INFO_LIFETIME_MS);

    notificationStore.dismiss(id);

    expect(historyTexts()).toEqual([]);
  });

  it("clears both lists and the armed timers", () => {
    notificationStore.push({ kind: "info", text: "a" });
    notificationStore.push({ kind: "error", text: "b" });

    notificationStore.clearAll();
    vi.advanceTimersByTime(10 * WARNING_LIFETIME_MS);

    expect(texts()).toEqual([]);
    expect(historyTexts()).toEqual([]);
    expect(notificationStore.bellCount).toBe(0);
  });

  it("treats a repeated id as the same notice", () => {
    notificationStore.push({ kind: "warning", text: "once", id: "stage:warning:once" });
    notificationStore.push({ kind: "warning", text: "once", id: "stage:warning:once" });

    expect(texts()).toEqual(["once"]);
    expect(historyTexts()).toEqual(["once"]);
    expect(notificationStore.toasts[0].count).toBe(1);
  });

  it("counts a repeated group and text instead of stacking a second toast", () => {
    notificationStore.push({ kind: "warning", text: "That prim is instanced", group: "gizmo-gate" });
    vi.advanceTimersByTime(COALESCE_MS);
    notificationStore.push({ kind: "warning", text: "That prim is instanced", group: "gizmo-gate" });
    notificationStore.push({ kind: "warning", text: "That prim is instanced", group: "gizmo-gate" });

    expect(texts()).toEqual(["That prim is instanced"]);
    expect(notificationStore.toasts[0].count).toBe(3);
    expect(historyTexts()).toEqual(["That prim is instanced"]);
  });

  it("re-arms the full lifetime when a grouped notice coalesces", () => {
    notificationStore.push({ kind: "warning", text: "That prim is instanced", group: "gizmo-gate" });
    // One second in, still inside the coalescing window.
    vi.advanceTimersByTime(1000);
    notificationStore.push({ kind: "warning", text: "That prim is instanced", group: "gizmo-gate" });

    // Past the first push's deadline, the re-armed timer still holds the toast.
    vi.advanceTimersByTime(WARNING_LIFETIME_MS - 999);
    expect(texts()).toEqual(["That prim is instanced"]);

    vi.advanceTimersByTime(1000);
    expect(texts()).toEqual([]);
  });

  it("stacks the same text again once the window has passed", () => {
    notificationStore.push({ kind: "warning", text: "That prim is instanced", group: "gizmo-gate" });
    vi.advanceTimersByTime(COALESCE_MS + 1);

    notificationStore.push({ kind: "warning", text: "That prim is instanced", group: "gizmo-gate" });

    expect(texts()).toHaveLength(2);
    expect(notificationStore.toasts.every((notice) => notice.count === 1)).toBe(true);
  });

  it("never coalesces without a group", () => {
    notificationStore.push({ kind: "info", text: "same text" });
    notificationStore.push({ kind: "info", text: "same text" });

    expect(texts()).toEqual(["same text", "same text"]);
  });

  it("does not coalesce two different texts of one group", () => {
    notificationStore.push({ kind: "warning", text: "a", group: "gizmo-gate" });
    notificationStore.push({ kind: "warning", text: "b", group: "gizmo-gate" });

    expect(texts()).toEqual(["b", "a"]);
  });

  it("caps the history and drops the oldest info or warning before an error", () => {
    notificationStore.push({ kind: "error", text: "the one that must survive" });
    for (let i = 0; i < MAX_HISTORY; i += 1) {
      notificationStore.push({ kind: "info", text: `info ${i}` });
    }

    const history = historyTexts();
    expect(history).toHaveLength(MAX_HISTORY);
    expect(history[0]).toBe(`info ${MAX_HISTORY - 1}`);
    expect(history).toContain("the one that must survive");
    // The oldest info went first, not the older error.
    expect(history).not.toContain("info 0");
  });

  it("keeps errors past the cap when nothing else is left to drop", () => {
    for (let i = 0; i < MAX_HISTORY + 5; i += 1) {
      notificationStore.push({ kind: "error", text: `error ${i}` });
    }

    const history = historyTexts();
    expect(history).toHaveLength(MAX_HISTORY);
    expect(history[0]).toBe(`error ${MAX_HISTORY + 4}`);
    expect(history).not.toContain("error 0");
  });
});
