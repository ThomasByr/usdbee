// The bell: badge, history panel, per-item dismiss, Close all, Escape, outside
// click, and disabled while the session has nothing to show.
// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";

import NotificationBell from "./NotificationBell.svelte";
import { notificationStore } from "#lib/notifications/notificationStore.svelte.js";

let host: HTMLElement;
let component: ReturnType<typeof mount>;

function render() {
  component = mount(NotificationBell, { target: host });
  flushSync();
}

function bell(): HTMLButtonElement {
  return host.querySelector<HTMLButtonElement>(".notice-bell")!;
}

function panel(): HTMLElement | null {
  return host.querySelector<HTMLElement>(".notice-panel");
}

function openPanel(): void {
  bell().click();
  flushSync();
}

function entries(): string[] {
  return [...host.querySelectorAll<HTMLElement>(".notice-entry")].map((entry) => entry.textContent!.trim());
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

describe("NotificationBell", () => {
  it("is disabled while the session has no notice", () => {
    render();

    expect(bell().disabled).toBe(true);
    expect(host.querySelector(".notice-badge")).toBeNull();
    openPanel();
    expect(panel()).toBeNull();
  });

  it("puts the count on the badge and in the accessible name", () => {
    notificationStore.push({ kind: "info", text: "a" });
    notificationStore.push({ kind: "warning", text: "b" });
    render();

    expect(host.querySelector(".notice-badge")!.textContent!.trim()).toBe("2");
    expect(bell().getAttribute("aria-label")).toBe("Notifications (2)");
    expect(bell().disabled).toBe(false);
  });

  it("opens the history newest first, with the text the producer sent", () => {
    notificationStore.push({ kind: "info", text: "older notice" });
    notificationStore.push({ kind: "error", text: "newer notice" });
    render();
    openPanel();

    expect(panel()!.getAttribute("role")).toBe("dialog");
    expect(panel()!.getAttribute("aria-label")).toBe("Notifications");
    expect(entries()).toEqual([
      expect.stringContaining("newer notice"),
      expect.stringContaining("older notice"),
    ]);
  });

  it("lists a notice that already faded off the screen", () => {
    notificationStore.push({ kind: "info", text: "faded" });
    render();
    vi.advanceTimersByTime(60000);
    flushSync();
    openPanel();

    expect(entries()).toEqual([expect.stringContaining("faded")]);
  });

  it("dismisses one entry from the panel", () => {
    notificationStore.push({ kind: "info", text: "keep" });
    notificationStore.push({ kind: "error", text: "drop" });
    render();
    openPanel();

    const close = host.querySelector<HTMLButtonElement>(".notice-entry-close")!;
    expect(close.getAttribute("aria-label")).toBe("Dismiss notification");
    close.click();
    flushSync();

    expect(entries()).toEqual([expect.stringContaining("keep")]);
    expect(notificationStore.bellCount).toBe(1);
  });

  it("closes itself once the last entry is dismissed", () => {
    notificationStore.push({ kind: "error", text: "only" });
    render();
    openPanel();

    host.querySelector<HTMLButtonElement>(".notice-entry-close")!.click();
    flushSync();

    expect(panel()).toBeNull();
    expect(bell().disabled).toBe(true);
  });

  it("empties the history from Close all", () => {
    notificationStore.push({ kind: "info", text: "a" });
    notificationStore.push({ kind: "error", text: "b" });
    render();
    openPanel();

    const closeAll = [...host.querySelectorAll<HTMLButtonElement>(".notice-panel button")].find(
      (button) => button.textContent!.trim() === "Close all",
    )!;
    closeAll.click();
    flushSync();

    expect(notificationStore.history).toEqual([]);
    expect(notificationStore.toasts).toEqual([]);
    expect(panel()).toBeNull();
  });

  it("closes on Escape", () => {
    notificationStore.push({ kind: "error", text: "a" });
    render();
    openPanel();

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    flushSync();

    expect(panel()).toBeNull();
  });

  it("closes on a click outside the bell", () => {
    notificationStore.push({ kind: "error", text: "a" });
    render();
    openPanel();

    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    flushSync();

    expect(panel()).toBeNull();
  });

  it("stays open for a click inside the panel", () => {
    notificationStore.push({ kind: "error", text: "a" });
    render();
    openPanel();

    panel()!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    flushSync();

    expect(panel()).not.toBeNull();
  });

  it("toggles shut from a second click on the bell", () => {
    notificationStore.push({ kind: "error", text: "a" });
    render();
    openPanel();
    openPanel();

    expect(panel()).toBeNull();
  });
});
