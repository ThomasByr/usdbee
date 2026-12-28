// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync } from "svelte";
import { watchStageNotices } from "./stageNoticeEffect.svelte.js";
import { notificationStore } from "../notifications/notificationStore.svelte.js";
import type { StageNoticeInput } from "./modalErrors.js";

let cleanup: (() => void) | undefined;

afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  notificationStore.clearAll();
});

describe("watchStageNotices", () => {
  it("does not re-add a composition notice after its toast is dismissed", () => {
    const input = $state<StageNoticeInput>({
      status: "ready",
      error: null,
      compositionErrors: ["w4-a-unique"],
      compositionNotices: [],
    });
    const openError = vi.fn();
    cleanup = $effect.root(() => {
      watchStageNotices(
        () => input,
        (notice) => notificationStore.push(notice),
        (text) => openError(text),
      );
    });
    flushSync();

    const id = "stage:error:w4-a-unique";
    expect(notificationStore.toasts.some((entry) => entry.id === id)).toBe(true);

    notificationStore.dismiss(id);
    flushSync();

    expect(notificationStore.toasts.some((entry) => entry.id === id)).toBe(false);
  });

  it("still publishes a new notice when stage composition errors change", () => {
    const input = $state<StageNoticeInput>({
      status: "ready",
      error: null,
      compositionErrors: ["w4-initial-unique"],
      compositionNotices: [],
    });
    const openError = vi.fn();
    cleanup = $effect.root(() => {
      watchStageNotices(
        () => input,
        (notice) => notificationStore.push(notice),
        (text) => openError(text),
      );
    });
    flushSync();

    input.compositionErrors = ["w4-b-unique"];
    flushSync();

    expect(notificationStore.toasts.some((entry) => entry.id === "stage:error:w4-b-unique")).toBe(true);
  });

  it("routes a stage error to the modal callback", () => {
    const input: StageNoticeInput = { status: "error", error: "boom", compositionErrors: [] };
    const openError = vi.fn();
    cleanup = $effect.root(() => {
      watchStageNotices(
        () => input,
        (notice) => notificationStore.push(notice),
        (text) => openError(text),
      );
    });
    flushSync();

    expect(openError).toHaveBeenLastCalledWith("Failed to open stage: boom");
  });
});
