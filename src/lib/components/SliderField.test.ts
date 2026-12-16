// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { mount, tick, unmount } from "svelte";

import SliderFieldHarness from "./__tests__/slider-field-harness.svelte";

let instance: ReturnType<typeof mount> | null = null;

afterEach(() => {
  if (instance !== null) unmount(instance);
  instance = null;
  document.body.innerHTML = "";
});

function mountField(overrides: Record<string, unknown> = {}) {
  let value = 0.5;
  const oncommit = vi.fn();
  const props = {
    caption: "Opacity",
    min: 0,
    max: 1,
    step: 0.1,
    defaultValue: 0.5,
    oncommit,
    ...overrides,
  };
  instance = mount(SliderFieldHarness, {
    target: document.body,
    props: {
      ...props,
      initial: (overrides.initial as number | undefined) ?? value,
      onvalue: (next: number) => {
        value = next;
      },
    },
  });
  return {
    oncommit,
    get value() {
      return value;
    },
  };
}

function range(): HTMLInputElement {
  return document.querySelector<HTMLInputElement>("input[type='range']")!;
}

function resetButton(): HTMLButtonElement {
  return document.querySelector<HTMLButtonElement>(".slider-reset")!;
}

describe("SliderField", () => {
  it("renders the caption, value text, linked label and reset button", async () => {
    mountField({ valueText: "50%" });
    await tick();

    const label = document.querySelector("label")!;
    expect(label.textContent).toBe("Opacity: 50%");
    expect(range().id).toBe(label.htmlFor);
    expect(label.htmlFor).not.toBe("");
    expect(resetButton().type).toBe("button");
    expect(resetButton().title).toBe("Reset to defaults");
    expect(resetButton().getAttribute("aria-label")).toBe("Reset Opacity to default");
    expect(resetButton().querySelector("svg")).not.toBeNull();
  });

  it("defaults the displayed value text to the bound value", async () => {
    mountField({ initial: 0.7 });
    await tick();

    expect(document.querySelector("label")!.textContent).toBe("Opacity: 0.7");
  });

  it("updates the bound value and display from the range input", async () => {
    const field = mountField({ initial: 0.2 });
    await tick();

    const input = range();
    expect(input.value).toBe("0.2");
    input.value = "0.8";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();

    expect(field.value).toBe(0.8);
    expect(document.querySelector("label")!.textContent).toBe("Opacity: 0.8");
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    expect(field.oncommit).toHaveBeenCalledTimes(1);
  });

  it("resets to the default value and commits", async () => {
    const field = mountField({ initial: 0.9 });
    await tick();
    expect(field.value).toBe(0.9);

    resetButton().click();
    await tick();

    expect(field.value).toBe(0.5);
    expect(range().value).toBe("0.5");
    expect(document.querySelector("label")!.textContent).toBe("Opacity: 0.5");
    expect(field.oncommit).toHaveBeenCalledTimes(1);
  });

  it("uses encode and decode for log-mapped ranges", async () => {
    const oncommit = vi.fn();
    const field = mountField({
      caption: "Scene Light Scale",
      initial: 1,
      min: -2,
      max: 3,
      step: 0.01,
      defaultValue: 1,
      valueText: "×1.00",
      encode: Math.log10,
      decode: (slider: number) => 10 ** slider,
      oncommit,
    });
    await tick();

    const input = range();
    expect(input.value).toBe("0");
    input.value = "1";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
    expect(field.value).toBe(10);

    resetButton().click();
    await tick();
    expect(field.value).toBe(1);
    expect(input.value).toBe("0");
    expect(oncommit).toHaveBeenCalledTimes(1);
  });
});
