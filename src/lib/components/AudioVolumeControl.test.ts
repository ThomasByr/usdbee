// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, tick, unmount } from "svelte";

const manager = vi.hoisted(() => ({
  setMasterVolume: vi.fn(),
  setMuted: vi.fn(),
  setSources: vi.fn(),
  update: vi.fn(),
  dispose: vi.fn(),
}));

vi.mock("#lib/render/sceneIntegration.js", () => ({
  getAudioManager: () => manager,
}));

import AudioVolumeControl from "./AudioVolumeControl.svelte";
import { playbackState } from "#lib/state/playbackState.svelte.js";
import { icons } from "./icons/icons.js";

let instance: ReturnType<typeof mount> | null = null;

beforeEach(() => {
  playbackState.masterVolume = 100;
  playbackState.muted = false;
  localStorage.clear();
  Object.values(manager).forEach((fn) => fn.mockClear());
});

afterEach(() => {
  if (instance !== null) unmount(instance);
  instance = null;
  document.body.innerHTML = "";
  vi.useRealTimers();
});

async function mountControl(): Promise<void> {
  instance = mount(AudioVolumeControl, { target: document.body });
  await tick();
}

const iconButton = () => document.querySelector<HTMLButtonElement>(".volume-btn")!;
const slider = () => document.querySelector<HTMLInputElement>(".volume-control .slider")!;
const resetButton = () => document.querySelector<HTMLButtonElement>(".volume-reset")!;
const controls = () => document.querySelector<HTMLDivElement>(".volume-controls")!;

// The icon map holds raw self-closing markup; the DOM serializes elements with
// closing tags. Normalise both so the rendered icon can be matched to its name.
function normalizeSvg(html: string): string {
  return html
    .trim()
    .replace(/<!---->/g, "")
    .replace(/\s*\/>/g, ">")
    .replace(/<\/(?:path|line|circle|rect|polygon)>/g, "");
}

function renderedIcon(): keyof typeof icons | undefined {
  const html = normalizeSvg(iconButton().querySelector("svg")!.innerHTML);
  const names = ["volumeMuted", "volumeLow", "volumeMid", "volumeHigh"] as const;
  return names.find((name) => html === normalizeSvg(icons[name]));
}

function persisted(): { masterVolume?: number; muted?: boolean } {
  return JSON.parse(localStorage.getItem("usdbee_playback") ?? "{}");
}

describe("AudioVolumeControl", () => {
  it("shows the high icon and Mute label at volume 100", async () => {
    await mountControl();

    expect(renderedIcon()).toBe("volumeHigh");
    expect(iconButton().getAttribute("aria-label")).toBe("Mute");
  });

  it("shows the mid icon at volume 60", async () => {
    playbackState.masterVolume = 60;
    await mountControl();

    expect(renderedIcon()).toBe("volumeMid");
  });

  it("shows the low icon at volume 20", async () => {
    playbackState.masterVolume = 20;
    await mountControl();

    expect(renderedIcon()).toBe("volumeLow");
  });

  it.each([
    [39, "volumeLow"],
    [40, "volumeMid"],
    [74, "volumeMid"],
    [75, "volumeHigh"],
  ])("shows %s at volume %i", async (volume, expected) => {
    playbackState.masterVolume = volume;
    await mountControl();

    expect(renderedIcon()).toBe(expected);
  });

  it("shows the muted icon and Unmute label while muted, whatever the slider value", async () => {
    playbackState.masterVolume = 100;
    playbackState.muted = true;
    await mountControl();

    expect(renderedIcon()).toBe("volumeMuted");
    expect(iconButton().getAttribute("aria-label")).toBe("Unmute");
  });

  it("toggles the muted flag, persists it and drives the manager", async () => {
    await mountControl();

    iconButton().click();
    await tick();
    expect(playbackState.muted).toBe(true);
    expect(persisted().muted).toBe(true);
    expect(manager.setMuted).toHaveBeenLastCalledWith(true);

    iconButton().click();
    await tick();
    expect(playbackState.muted).toBe(false);
    expect(persisted().muted).toBe(false);
    expect(manager.setMuted).toHaveBeenLastCalledWith(false);
  });

  it("sets master volume from the slider and drives the manager", async () => {
    await mountControl();

    const input = slider();
    input.value = "60";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();

    expect(playbackState.masterVolume).toBe(60);
    expect(persisted().masterVolume).toBe(60);
    expect(manager.setMasterVolume).toHaveBeenLastCalledWith(0.6);
  });

  it("resets the volume to 100 without clearing the muted flag", async () => {
    playbackState.masterVolume = 40;
    playbackState.muted = true;
    await mountControl();

    const button = resetButton();
    expect(button.title).toBe("Reset to defaults");
    button.click();
    await tick();

    expect(playbackState.masterVolume).toBe(100);
    expect(persisted().masterVolume).toBe(100);
    expect(manager.setMasterVolume).toHaveBeenLastCalledWith(1);
    expect(playbackState.muted).toBe(true);
    expect(renderedIcon()).toBe("volumeMuted");
  });

  it("collapses the slider so the hidden state reserves no layout", async () => {
    await mountControl();

    expect(controls().classList.contains("revealed")).toBe(false);
  });

  it("reveals on mouseenter and hides after the leave delay", async () => {
    vi.useFakeTimers();
    await mountControl();
    const root = document.querySelector<HTMLDivElement>(".volume-control")!;

    root.dispatchEvent(new MouseEvent("mouseenter"));
    await tick();
    expect(controls().classList.contains("revealed")).toBe(true);

    root.dispatchEvent(new MouseEvent("mouseleave"));
    await vi.advanceTimersByTimeAsync(250);
    await tick();
    expect(controls().classList.contains("revealed")).toBe(false);
  });

  it("treats volume 0 as the muted icon without setting the muted flag", async () => {
    await mountControl();

    const input = slider();
    input.value = "0";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();

    expect(playbackState.masterVolume).toBe(0);
    expect(playbackState.muted).toBe(false);
    expect(renderedIcon()).toBe("volumeMuted");
    expect(manager.setMasterVolume).toHaveBeenLastCalledWith(0);
  });

  it("drops focus after a mouse click so Space stays with the viewport", async () => {
    await mountControl();

    const button = iconButton();
    button.focus();
    expect(document.activeElement).toBe(button);

    // detail 1 = mouse activation: the button must blur itself.
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    await tick();
    expect(playbackState.muted).toBe(true);
    expect(document.activeElement).not.toBe(button);

    // detail 0 = keyboard activation: focus stays for keyboard users.
    const reset = resetButton();
    reset.focus();
    reset.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
    await tick();
    expect(playbackState.masterVolume).toBe(100);
    expect(document.activeElement).toBe(reset);

    // The volume slider blurs on mouseup (drag release), never on keys.
    const input = slider();
    input.focus();
    expect(document.activeElement).toBe(input);
    input.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    await tick();
    expect(document.activeElement).not.toBe(input);
  });
});
