// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { mount, tick, unmount } from "svelte";

import DropdownHarness from "./__tests__/dropdown-harness.svelte";

const OPTIONS = [
  { value: "a", label: "Alpha" },
  { value: "b", label: "Beta", detail: "Second option" },
  { value: "c", label: "Gamma", disabled: true },
  { value: "d", label: "Delta" },
];

let instance: ReturnType<typeof mount> | null = null;

afterEach(() => {
  if (instance !== null) unmount(instance);
  instance = null;
  document.body.innerHTML = "";
});

function mountDropdown(overrides: Record<string, unknown> = {}) {
  const onchange = vi.fn();
  let latest: string | number | undefined;
  instance = mount(DropdownHarness, {
    target: document.body,
    props: {
      options: OPTIONS,
      onchange,
      onvalue: (next: string | number) => {
        latest = next;
      },
      ...overrides,
    },
  });
  return {
    onchange,
    getValue: () => latest,
  };
}

function root(): HTMLElement {
  return document.querySelector<HTMLElement>(".dropdown-root")!;
}

function trigger(): HTMLButtonElement {
  return document.querySelector<HTMLButtonElement>(".dropdown-trigger")!;
}

function menu(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".dropdown-menu");
}

function options(): HTMLButtonElement[] {
  return Array.from(document.querySelectorAll<HTMLButtonElement>(".dropdown-option"));
}

function optionFor(value: string): HTMLButtonElement {
  return document.querySelector<HTMLButtonElement>(`.dropdown-option[data-value="${value}"]`)!;
}

function press(target: EventTarget, key: string): void {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
}

async function settle(): Promise<void> {
  await tick();
  await Promise.resolve();
  await tick();
}

async function openMenu(): Promise<void> {
  trigger().click();
  await settle();
}

describe("Dropdown", () => {
  it("renders the selected label on the trigger", async () => {
    mountDropdown({ initial: "a" });
    await tick();

    expect(trigger().querySelector(".dropdown-name")!.textContent).toBe("Alpha");
    expect(trigger().querySelector(".dropdown-detail")).toBeNull();
  });

  it("renders the selected detail on the trigger", async () => {
    mountDropdown({ initial: "b" });
    await tick();

    expect(trigger().querySelector(".dropdown-name")!.textContent).toBe("Beta");
    expect(trigger().querySelector(".dropdown-detail")!.textContent).toBe("Second option");
  });

  it("starts closed and opens a listbox with all options on click", async () => {
    mountDropdown();
    await tick();

    expect(menu()).toBeNull();
    expect(trigger().getAttribute("aria-expanded")).toBe("false");

    await openMenu();

    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(menu()!.getAttribute("role")).toBe("listbox");
    expect(options()).toHaveLength(4);
    expect(optionFor("a").getAttribute("aria-selected")).toBe("true");
    expect(optionFor("b").getAttribute("aria-selected")).toBe("false");
    expect(optionFor("b").querySelector(".dropdown-detail")!.textContent).toBe("Second option");
    expect(optionFor("a").querySelector(".dropdown-detail")).toBeNull();
  });

  it("selects an option, closes, refocuses the trigger and updates the display", async () => {
    const { onchange, getValue } = mountDropdown();
    await tick();
    await openMenu();

    optionFor("b").click();
    await settle();

    expect(onchange).toHaveBeenCalledWith("b");
    expect(getValue()).toBe("b");
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    expect(trigger().querySelector(".dropdown-name")!.textContent).toBe("Beta");
    expect(trigger().querySelector(".dropdown-detail")!.textContent).toBe("Second option");
  });

  it("opens with ArrowDown on the trigger and focuses the first enabled option", async () => {
    mountDropdown();
    await tick();

    press(trigger(), "ArrowDown");
    await settle();

    expect(menu()).not.toBeNull();
    expect(document.activeElement).toBe(optionFor("a"));
  });

  it("opens with ArrowUp on the trigger and focuses the last enabled option", async () => {
    mountDropdown();
    await tick();

    press(trigger(), "ArrowUp");
    await settle();

    expect(menu()).not.toBeNull();
    expect(document.activeElement).toBe(optionFor("d"));
  });

  it("cycles options with ArrowDown and ArrowUp, skipping disabled ones", async () => {
    mountDropdown();
    await tick();
    await openMenu();

    optionFor("a").focus();
    press(document.activeElement!, "ArrowDown");
    expect(document.activeElement).toBe(optionFor("b"));

    press(document.activeElement!, "ArrowDown");
    expect(document.activeElement).toBe(optionFor("d"));

    press(document.activeElement!, "ArrowDown");
    expect(document.activeElement).toBe(optionFor("a"));

    press(document.activeElement!, "ArrowUp");
    expect(document.activeElement).toBe(optionFor("d"));
  });

  it("jumps to the first and last enabled option with Home and End", async () => {
    mountDropdown();
    await tick();
    await openMenu();

    optionFor("b").focus();
    press(document.activeElement!, "End");
    expect(document.activeElement).toBe(optionFor("d"));

    press(document.activeElement!, "Home");
    expect(document.activeElement).toBe(optionFor("a"));
  });

  it("closes on Escape, refocuses the trigger and keeps the event from window", async () => {
    mountDropdown();
    const windowSpy = vi.fn();
    window.addEventListener("keydown", windowSpy);
    await tick();
    await openMenu();
    optionFor("b").focus();

    press(document.activeElement!, "Escape");
    await settle();

    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    expect(windowSpy).not.toHaveBeenCalled();
    window.removeEventListener("keydown", windowSpy);
  });

  it("closes on Tab, prevents default and keeps focus on the trigger", async () => {
    mountDropdown();
    await tick();
    await openMenu();
    optionFor("b").focus();
    const event = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });

    document.activeElement!.dispatchEvent(event);
    await settle();

    expect(menu()).toBeNull();
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(trigger());
  });

  it("closes on Tab when focus is still on the trigger", async () => {
    mountDropdown();
    await tick();
    await openMenu();
    trigger().focus();
    const event = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });

    trigger().dispatchEvent(event);
    await settle();

    expect(menu()).toBeNull();
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(trigger());
  });

  it("closes on an outside mousedown but not on an inside mousedown", async () => {
    mountDropdown();
    await tick();
    await openMenu();

    optionFor("b").dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await tick();
    expect(menu()).not.toBeNull();

    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await settle();
    expect(menu()).toBeNull();
  });

  it("does not open when the trigger is disabled", async () => {
    mountDropdown({ disabled: true });
    await tick();

    trigger().click();
    await tick();

    expect(menu()).toBeNull();
    expect(trigger().disabled).toBe(true);
  });

  it("adds the compact class and renders a 12px caret", async () => {
    mountDropdown();
    await tick();

    expect(root().classList.contains("compact")).toBe(false);
    expect(trigger().querySelector(".dropdown-caret svg")!.getAttribute("width")).toBe("14");

    document.body.innerHTML = "";
    if (instance !== null) unmount(instance);
    mountDropdown({ compact: true });
    await tick();

    expect(root().classList.contains("compact")).toBe(true);
    expect(trigger().querySelector(".dropdown-caret svg")!.getAttribute("width")).toBe("12");
  });
});

describe("Dropdown menu fit", () => {
  const originalInnerWidth = Object.getOwnPropertyDescriptor(window, "innerWidth");

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalInnerWidth) Object.defineProperty(window, "innerWidth", originalInnerWidth);
  });

  function setViewportWidth(width: number): void {
    Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
  }

  function mockRects(rootRect: { left: number; right: number; width: number }, menuWidth: number): void {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const rect = this.classList.contains("dropdown-root")
        ? rootRect
        : this.classList.contains("dropdown-menu")
          ? { left: 0, right: menuWidth, width: menuWidth }
          : { left: 0, right: 0, width: 0 };
      return { ...rect, top: 0, bottom: 0, height: 0, x: rect.left, y: 0, toJSON: () => rect } as DOMRect;
    });
  }

  it("right-aligns and clamps the menu when the trigger sits near the right edge", async () => {
    setViewportWidth(380);
    mountDropdown();
    await tick();
    mockRects({ left: 300, right: 368, width: 68 }, 90);

    await openMenu();

    expect(menu()!.classList.contains("align-right")).toBe(true);
    expect(menu()!.style.maxWidth).toBe("90px");

    trigger().click();
    await settle();
    mockRects({ left: 50, right: 118, width: 68 }, 90);
    await openMenu();

    expect(menu()!.classList.contains("align-right")).toBe(false);
  });

  it("keeps the menu left-aligned when it fits to the right", async () => {
    setViewportWidth(380);
    mountDropdown();
    await tick();
    mockRects({ left: 50, right: 118, width: 68 }, 90);

    await openMenu();

    expect(menu()!.classList.contains("align-right")).toBe(false);
    expect(menu()!.style.maxWidth).toBe("90px");
  });
});
