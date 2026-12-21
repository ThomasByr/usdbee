// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { mount, tick, unmount } from "svelte";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

import SettingsTab from "./tabs/SettingsTab.svelte";
import { DEFAULT_KEYBINDINGS, controlsState, resetKeybindings } from "#lib/state/controlsState.svelte.js";

let instance: ReturnType<typeof mount> | null = null;

afterEach(() => {
  if (instance !== null) unmount(instance);
  instance = null;
  document.body.innerHTML = "";
});

function mountTab(hasAnimation = false, overrides: Record<string, unknown> = {}) {
  resetKeybindings();
  instance = mount(SettingsTab, {
    target: document.body,
    props: {
      showWireframe: false,
      showGrid: true,
      showBoundingBox: false,
      moveSpeedFactor: 1,
      rotSpeedFactor: 1,
      invertMouseX: false,
      invertMouseY: false,
      mouseButtonLeft: "rotate",
      mouseButtonMiddle: "zoom",
      mouseButtonRight: "pan",
      keybindings: controlsState.keybindings,
      backgroundColor: "#1e1e1e",
      activeCameraIndex: -1,
      omniverseUrl: "",
      usdCameras: [],
      triangleCount: 0,
      hasAnimation,
      saveControlPreferences: () => {},
      updateOmniverseUrl: () => {},
      ...overrides,
    },
  });
}

// The list order follows the binding object, so pick the row by action key.
function keyButton(action: string) {
  return document.querySelector<HTMLButtonElement>(`[data-action="${action}"] .keybtn`)!;
}

describe("SettingsTab keyboard section", () => {
  it("gives every binding a recorder and both reset buttons", async () => {
    mountTab();
    await tick();

    expect(document.querySelectorAll(".keybtn").length).toBe(Object.keys(DEFAULT_KEYBINDINGS).length);
    const labels = [...document.querySelectorAll(".reset-btn")].map((b) => b.textContent!.trim());
    expect(labels).toContain("Reset keyboard");
    expect(document.querySelector('[data-action="playPause"] span')!.textContent!.trim()).toBe(
      "Play / Pause",
    );
    expect(document.querySelector('[data-action="cycleCamera"] span')!.textContent!.trim()).toBe(
      "Cycle Through Cameras",
    );
    expect(labels).toContain("Reset controls");
  });

  it("lists frame stepping with their keys", async () => {
    mountTab();
    await tick();
    expect(document.querySelector('[data-action="nextFrame"]')!.textContent).toContain("Next Frame");
    expect(keyButton("nextFrame").textContent!.trim()).toBe("Arrow Right");
    expect(document.querySelector('[data-action="previousFrame"]')!.textContent).toContain("Previous Frame");
    expect(keyButton("previousFrame").textContent!.trim()).toBe("Arrow Left");
  });

  it("lists the tab shortcuts with their labels and keys", async () => {
    mountTab();
    await tick();

    const rows: [string, string, string][] = [
      ["nextTab", "Next Tab", "Ctrl+Tab"],
      ["previousTab", "Previous Tab", "Ctrl+Shift+Tab"],
      ["closeTab", "Close Tab", "Ctrl+W"],
      ["swapTabNext", "Swap With Next Tab", "Ctrl+Page Down"],
      ["swapTabPrevious", "Swap With Previous Tab", "Ctrl+Page Up"],
    ];
    for (const [action, label, keys] of rows) {
      expect(document.querySelector(`[data-action="${action}"] span`)!.textContent!.trim()).toBe(label);
      expect(keyButton(action).textContent!.trim()).toBe(keys);
    }
  });

  it("tags the playback bindings while the scene has no animation", async () => {
    mountTab();
    await tick();

    for (const action of ["playPause", "nextFrame", "previousFrame"]) {
      const tag = document.querySelector(`[data-action="${action}"] .needs-anim`);
      expect(tag?.textContent?.trim()).toBe("needs animation");
    }
    expect(document.querySelector('[data-action="forward"] .needs-anim')).toBeNull();
    // Rebindable on any scene: the recorder stays live behind the tag.
    expect(keyButton("nextFrame").disabled).toBe(false);
  });

  it("drops the tags while an animated scene is loaded", async () => {
    mountTab(true);
    await tick();

    expect(document.querySelectorAll(".needs-anim").length).toBe(0);
  });

  it("resets the keybindings from the Reset keyboard button", async () => {
    resetKeybindings();
    mountTab();
    controlsState.keybindings.forward = "x";
    await tick();
    expect(keyButton("forward").textContent!.trim()).toBe("X");

    const button = [...document.querySelectorAll<HTMLButtonElement>(".reset-btn")].find(
      (b) => b.textContent!.trim() === "Reset keyboard",
    )!;
    button.click();
    await tick();

    expect(controlsState.keybindings.forward).toBe("z");
    expect(keyButton("forward").textContent!.trim()).toBe("Z");
  });

  it("persists a captured binding to usdbee_keybindings", async () => {
    localStorage.clear();
    mountTab();
    await tick();

    keyButton("forward").click();
    await tick();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "x" }));
    await tick();

    expect(controlsState.keybindings.forward).toBe("x");
    expect(JSON.parse(localStorage.getItem("usdbee_keybindings")!).forward).toBe("x");
  });
});

describe("SettingsTab speed sliders", () => {
  it("resets each speed slider to 1.0 and saves control preferences", async () => {
    const save = vi.fn();
    mountTab(false, { moveSpeedFactor: 2.5, rotSpeedFactor: 3, saveControlPreferences: save });
    await tick();

    const sliders = [...document.querySelectorAll<HTMLInputElement>(".settings-panel input[type='range']")];
    expect(sliders).toHaveLength(2);
    expect(sliders[0]!.value).toBe("2.5");
    const resets = [...document.querySelectorAll<HTMLButtonElement>(".slider-reset")];
    expect(resets).toHaveLength(2);
    for (const reset of resets) {
      expect(reset.title).toBe("Reset to defaults");
    }

    resets[0]!.click();
    await tick();
    expect(sliders[0]!.value).toBe("1");
    expect(document.body.textContent).toContain("Movement Speed: x1.0");
    expect(save).toHaveBeenCalledTimes(1);

    resets[1]!.click();
    await tick();
    expect(sliders[1]!.value).toBe("1");
    expect(document.body.textContent).toContain("Rotation Speed: x1.0");
    expect(save).toHaveBeenCalledTimes(2);
  });
});
