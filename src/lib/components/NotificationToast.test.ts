// The corner toasts: one card per live notice, bottom-right, at most three.
// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";

import NotificationToast from "./NotificationToast.svelte";
import {
  INFO_LIFETIME_MS,
  WARNING_LIFETIME_MS,
  notificationStore,
} from "#lib/notifications/notificationStore.svelte.js";

let host: HTMLElement;
let component: ReturnType<typeof mount>;

function render() {
  component = mount(NotificationToast, { target: host });
  flushSync();
}

function cards(): HTMLElement[] {
  return [...host.querySelectorAll<HTMLElement>(".notice-toast")];
}

beforeEach(() => {
  vi.useFakeTimers();
  notificationStore.clearAll();
  host = document.createElement("div");
  document.body.appendChild(host);
});

afterEach(() => {
  if (component) unmount(component);
  host.remove();
  notificationStore.clearAll();
  vi.useRealTimers();
});

describe("NotificationToast", () => {
  it("keeps the live region in place while there is no notice", () => {
    render();

    // The region must exist before its first content, or screen readers miss it.
    const stack = host.querySelector<HTMLElement>(".notice-stack")!;
    expect(stack.getAttribute("role")).toBe("status");
    expect(stack.getAttribute("aria-live")).toBe("polite");
    expect(stack.textContent!.trim()).toBe("");
    expect(cards()).toEqual([]);
  });

  it("announces the notice in a polite live region", () => {
    notificationStore.push({ kind: "info", text: "1 MaterialX document could not be read: King.mtlx" });
    render();

    const stack = host.querySelector<HTMLElement>(".notice-stack")!;
    expect(stack.getAttribute("role")).toBe("status");
    expect(stack.getAttribute("aria-live")).toBe("polite");
    expect(stack.textContent).toContain("1 MaterialX document could not be read: King.mtlx");
  });

  it("stacks the newest notice last so it grows upward", () => {
    notificationStore.push({ kind: "error", text: "older" });
    notificationStore.push({ kind: "error", text: "newer" });
    render();

    // Newest first in the store; a column-reverse stack paints it at the bottom.
    expect(cards().map((card) => card.textContent!.trim())).toEqual([
      expect.stringContaining("newer"),
      expect.stringContaining("older"),
    ]);
  });

  it("dismisses from its own button", () => {
    notificationStore.push({ kind: "error", text: "Error in </Assets/Leg>" });
    render();

    const close = host.querySelector<HTMLButtonElement>(".notice-close")!;
    expect(close.getAttribute("aria-label")).toBe("Dismiss notification");
    close.click();
    flushSync();

    expect(cards()).toEqual([]);
    expect(notificationStore.history).toEqual([]);
  });

  it("shows how often a grouped notice repeated", () => {
    notificationStore.push({ kind: "warning", text: "That prim is instanced", group: "gizmo-gate" });
    notificationStore.push({ kind: "warning", text: "That prim is instanced", group: "gizmo-gate" });
    render();

    expect(host.querySelector(".notice-count")!.textContent!.trim()).toBe("2");
  });

  it("hides the count for a single notice", () => {
    notificationStore.push({ kind: "warning", text: "once" });
    render();

    expect(host.querySelector(".notice-count")).toBeNull();
  });

  it("pauses the lifetime on hover and resumes when the pointer leaves", () => {
    notificationStore.push({ kind: "info", text: "hovered" });
    render();
    const card = cards()[0];

    card.dispatchEvent(new MouseEvent("mouseenter"));
    flushSync();
    vi.advanceTimersByTime(INFO_LIFETIME_MS * 2);
    flushSync();
    expect(cards()).toHaveLength(1);

    card.dispatchEvent(new MouseEvent("mouseleave"));
    flushSync();
    vi.advanceTimersByTime(INFO_LIFETIME_MS);
    flushSync();
    expect(cards()).toEqual([]);
    // Faded, not dismissed: the bell still lists it.
    expect(notificationStore.history).toHaveLength(1);
  });

  it("fades an info on its own", () => {
    notificationStore.push({ kind: "info", text: "gone in eight seconds" });
    render();

    vi.advanceTimersByTime(INFO_LIFETIME_MS - 1);
    flushSync();
    expect(cards()).toHaveLength(1);

    vi.advanceTimersByTime(1);
    flushSync();
    expect(cards()).toEqual([]);
  });

  it("keeps a warning longer than an info", () => {
    notificationStore.push({ kind: "warning", text: "still here" });
    render();

    vi.advanceTimersByTime(WARNING_LIFETIME_MS - 1);
    flushSync();
    expect(cards()).toHaveLength(1);
  });

  it("never fades an error", () => {
    notificationStore.push({ kind: "error", text: "Error in </Assets/Leg>" });
    render();

    vi.advanceTimersByTime(WARNING_LIFETIME_MS * 10);
    flushSync();
    expect(cards()).toHaveLength(1);
  });
});
