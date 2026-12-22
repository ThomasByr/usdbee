// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { mount, unmount, tick } from "svelte";

import ConfirmModal from "./ConfirmModal.svelte";
import ConfirmModalHarness from "./__tests__/confirm-modal-harness.svelte";

let onCancel: Mock<() => void>;
let onConfirm: Mock<() => void>;
let instance: ReturnType<typeof mount> | null = null;

function mountConfirm(danger = false) {
  instance = mount(ConfirmModal, {
    target: document.body,
    props: {
      title: "Confirm title",
      confirmLabel: "Do it",
      danger,
      onCancel,
      onConfirm,
    },
  });
  return instance;
}

function buttonNamed(name: string): HTMLButtonElement {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent?.trim() === name,
  )!;
}

beforeEach(() => {
  document.body.innerHTML = "";
  onCancel = vi.fn<() => void>();
  onConfirm = vi.fn<() => void>();
});

afterEach(() => {
  if (instance !== null) unmount(instance);
  instance = null;
});

describe("ConfirmModal", () => {
  it("renders the title and body inside the dialog", async () => {
    instance = mount(ConfirmModalHarness, {
      target: document.body,
      props: { onCancel, onConfirm },
    });
    await tick();

    expect(document.querySelector('[role="dialog"] h3')!.textContent).toBe("Confirm title");
    expect(document.querySelector('[role="dialog"] p')!.textContent).toBe("Confirm body text");
    expect(buttonNamed("Do it").classList.contains("danger")).toBe(true);
  });

  it("clicking cancel calls only onCancel", async () => {
    mountConfirm();
    await tick();

    buttonNamed("Cancel").click();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("clicking confirm calls only onConfirm and leaves the dialog mounted", async () => {
    mountConfirm();
    await tick();

    buttonNamed("Do it").click();
    await tick();
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("calls onCancel on Escape", async () => {
    mountConfirm();
    await tick();

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("adds the danger class to the confirm button when requested", async () => {
    mountConfirm(true);
    await tick();

    expect(buttonNamed("Do it").classList.contains("danger")).toBe(true);
    expect(buttonNamed("Cancel").classList.contains("danger")).toBe(false);
  });
});
