// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { bindPopoverDismiss } from "./popoverDismiss";

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  document.body.innerHTML = "";
});

function bind(isInside: (target: Node) => boolean, onDismiss: () => void, onEscape?: () => void) {
  const cleanup = bindPopoverDismiss({ isInside, onDismiss, onEscape });
  cleanups.push(cleanup);
  return cleanup;
}

function mousedown(target: EventTarget): void {
  target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
}

function keydown(key: string): void {
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
}

describe("bindPopoverDismiss", () => {
  it("calls onDismiss for a mousedown outside", () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    const onDismiss = vi.fn();
    bind((target) => root.contains(target), onDismiss);

    mousedown(document.body);

    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("ignores a mousedown inside", () => {
    const root = document.createElement("div");
    const child = document.createElement("span");
    root.appendChild(child);
    document.body.appendChild(root);
    const onDismiss = vi.fn();
    bind((target) => root.contains(target), onDismiss);

    mousedown(child);

    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("calls onEscape on Escape and stops it reaching window", () => {
    const onDismiss = vi.fn();
    const onEscape = vi.fn();
    const windowSpy = vi.fn();
    window.addEventListener("keydown", windowSpy);
    bind(() => false, onDismiss, onEscape);

    keydown("Escape");

    expect(onEscape).toHaveBeenCalledTimes(1);
    expect(onDismiss).not.toHaveBeenCalled();
    expect(windowSpy).not.toHaveBeenCalled();
    window.removeEventListener("keydown", windowSpy);
  });

  it("falls back to onDismiss on Escape when no onEscape is given", () => {
    const onDismiss = vi.fn();
    const windowSpy = vi.fn();
    window.addEventListener("keydown", windowSpy);
    bind(() => false, onDismiss);

    keydown("Escape");

    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(windowSpy).not.toHaveBeenCalled();
    window.removeEventListener("keydown", windowSpy);
  });

  it("ignores non-Escape keys", () => {
    const onDismiss = vi.fn();
    const onEscape = vi.fn();
    bind(() => false, onDismiss, onEscape);

    keydown("ArrowDown");

    expect(onDismiss).not.toHaveBeenCalled();
    expect(onEscape).not.toHaveBeenCalled();
  });

  it("removes both listeners on cleanup", () => {
    const onDismiss = vi.fn();
    const onEscape = vi.fn();
    const cleanup = bind(() => false, onDismiss, onEscape);

    cleanup();

    mousedown(document.body);
    keydown("Escape");

    expect(onDismiss).not.toHaveBeenCalled();
    expect(onEscape).not.toHaveBeenCalled();
  });
});
