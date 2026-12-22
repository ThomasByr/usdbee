// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

import { measureMenuPlacement } from "./dropdownMenuPlacement";

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    right: left + width,
    top,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function createMenu(triggerLeft: number, triggerWidth: number, menuWidth: number) {
  const container = document.createElement("div");
  container.style.overflowY = "auto";
  container.style.padding = "12px";
  const root = document.createElement("div");
  const menu = document.createElement("div");
  root.appendChild(menu);
  container.appendChild(root);
  document.body.appendChild(container);

  Object.defineProperty(container, "offsetWidth", { value: 380 });
  Object.defineProperty(container, "clientWidth", { value: 366 });
  vi.spyOn(container, "getBoundingClientRect").mockReturnValue(rect(0, 0, 380, 300));
  vi.spyOn(root, "getBoundingClientRect").mockReturnValue(rect(triggerLeft, 20, triggerWidth, 30));
  vi.spyOn(menu, "getBoundingClientRect").mockReturnValue(rect(0, 50, menuWidth, 100));
  return { root, menu };
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("measureMenuPlacement", () => {
  it("returns null while the trigger or menu has zero size", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    expect(measureMenuPlacement(container, container)).toBeNull();
  });

  it("clamps to the clipping ancestor content box and widens toward the larger side", () => {
    const { root, menu } = createMenu(280, 68, 90);

    const result = measureMenuPlacement(root, menu);

    // Content box is 12..354; margin 8 gives 20..346. Left has 328px, right 66px.
    expect(result).toEqual({ alignRight: true, maxWidth: 90 });
  });

  it("left-aligns when the right side has more room inside the content box", () => {
    const { root, menu } = createMenu(100, 68, 90);

    const result = measureMenuPlacement(root, menu);

    // Left has 148px, right 246px.
    expect(result).toEqual({ alignRight: false, maxWidth: 90 });
  });
});
