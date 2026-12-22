// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, tick, unmount } from "svelte";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn(async () => {}) }));

const devRuntime = vi.hoisted(() => ({ current: false }));
vi.mock("#lib/utils/appRestart.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/utils/appRestart.js")>();
  return { ...actual, isDevRuntime: () => devRuntime.current };
});

import { invoke } from "@tauri-apps/api/core";
import { relaunch } from "@tauri-apps/plugin-process";
import { gpuState } from "#lib/state/gpuState.svelte.js";
import SettingsTab from "./tabs/SettingsTab.svelte";
import { DEFAULT_KEYBINDINGS, controlsState, resetKeybindings } from "#lib/state/controlsState.svelte.js";

let instance: ReturnType<typeof mount> | null = null;

const mockedInvoke = vi.mocked(invoke);

const GPU_REPORT = {
  supported: true,
  switchable: true,
  high_name: "NVIDIA GeForce RTX 4060 Laptop GPU",
  low_name: "Intel(R) Iris(R) Xe Graphics",
  running_mode: "high",
  stored_mode: "high",
};

beforeEach(() => {
  devRuntime.current = false;
  mockedInvoke.mockReset();
  gpuState.report = null;
  gpuState.storedMode = null;
  gpuState.pendingRestart = false;
});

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

async function settle(): Promise<void> {
  await tick();
  await tick();
}

function mockGpu(report: unknown, setError?: string): void {
  mockedInvoke.mockImplementation(async (command: string) => {
    if (command === "gpu_status") return report;
    if (command === "set_gpu_pref") {
      if (setError !== undefined) throw setError;
      return null;
    }
    return undefined;
  });
}

function gpuTrigger(): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>(".gpu-picker .dropdown-trigger");
}

async function openGpuMenu(): Promise<void> {
  gpuTrigger()!.click();
  await settle();
}

async function changeGpu(mode: string): Promise<void> {
  await openGpuMenu();
  document.querySelector<HTMLButtonElement>(`.gpu-picker [role="option"][data-value="${mode}"]`)!.click();
  await settle();
}

function buttonNamed(name: string): HTMLButtonElement {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent?.trim() === name,
  )!;
}

describe("SettingsTab GPU group", () => {
  it("shows the active GPU and offers the three GPU modes", async () => {
    mockGpu(GPU_REPORT);
    mountTab(false, { usingGpu: "NVIDIA GeForce RTX 4060 Laptop GPU" });
    await settle();

    expect(document.body.textContent).toContain("Using GPU: NVIDIA GeForce RTX 4060 Laptop GPU");
    const trigger = gpuTrigger()!;
    expect(trigger).not.toBeNull();
    expect(trigger.textContent).toContain("High performance");
    expect(trigger.textContent).toContain("NVIDIA GeForce RTX 4060 Laptop GPU");

    await openGpuMenu();
    const options = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    expect(options).toHaveLength(3);
    expect(options[0]!.textContent).toContain("Automatic (Windows default)");
    expect(options[1]!.textContent).toContain("High performance");
    expect(options[1]!.textContent).toContain("NVIDIA GeForce RTX 4060 Laptop GPU");
    expect(options[2]!.textContent).toContain("Power saving");
    expect(options[2]!.textContent).toContain("Intel(R) Iris(R) Xe Graphics");
  });

  it("hides the GPU picker on unsupported platforms", async () => {
    mockGpu({ ...GPU_REPORT, supported: false });
    mountTab();
    await settle();

    expect(gpuTrigger()).toBeNull();
    expect(document.body.textContent).toContain("GPU selection is available on Windows only.");
  });

  it("hides the GPU picker on single-GPU systems", async () => {
    mockGpu({ ...GPU_REPORT, switchable: false });
    mountTab();
    await settle();

    expect(gpuTrigger()).toBeNull();
    expect(document.body.textContent).toContain("This system has a single GPU.");
  });

  it("closes the GPU menu on Escape", async () => {
    mockGpu(GPU_REPORT);
    mountTab();
    await settle();

    await openGpuMenu();
    expect(document.querySelector('[role="listbox"]')).not.toBeNull();

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle();

    expect(document.querySelector('[role="listbox"]')).toBeNull();
  });

  it("opens the restart modal after saving and keeps the hint on Restart Later", async () => {
    mockGpu(GPU_REPORT);
    mountTab();
    await settle();

    await changeGpu("low");

    expect(mockedInvoke).toHaveBeenCalledWith("set_gpu_pref", { mode: "low" });
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(document.body.textContent).toContain("Restart Required");

    buttonNamed("Restart Later").click();
    await settle();

    expect(document.body.textContent).not.toContain("Restart Required");
    expect(document.body.textContent).toContain("Restart usdbee to apply.");
  });

  it("relaunches from the restart modal", async () => {
    mockGpu(GPU_REPORT);
    const mockedRelaunch = vi.mocked(relaunch);
    mockedRelaunch.mockClear();
    mountTab();
    await settle();

    await changeGpu("low");
    buttonNamed("Restart Now").click();
    await settle();

    expect(mockedRelaunch).toHaveBeenCalledTimes(1);
  });

  it("shows the dev hint instead of Restart Now in development mode", async () => {
    devRuntime.current = true;
    mockGpu(GPU_REPORT);
    const mockedRelaunch = vi.mocked(relaunch);
    mockedRelaunch.mockClear();
    mountTab();
    await settle();

    await changeGpu("low");

    expect(document.body.textContent).toContain("Development mode");
    expect(document.body.textContent).toContain("npm run tauri dev");
    expect(document.querySelector("strong")?.textContent).toContain("Close usdbee and rerun");
    expect(document.querySelector("strong")?.textContent).toContain("npm run tauri dev");
    expect(document.querySelector("code")?.textContent).toBe("npm run tauri dev");
    expect(
      [...document.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Restart Now"),
    ).toBe(false);
    expect(mockedRelaunch).not.toHaveBeenCalled();

    buttonNamed("OK").click();
    await settle();

    expect(document.body.textContent).not.toContain("Restart Required");
    expect(document.body.textContent).toContain("Restart usdbee to apply.");
  });

  it("reverts the trigger and shows the error when saving fails", async () => {
    mockGpu(GPU_REPORT, "disk full");
    mountTab();
    await settle();

    await changeGpu("low");

    expect(gpuTrigger()!.textContent).toContain("High performance");
    expect(gpuTrigger()!.textContent).toContain("NVIDIA GeForce RTX 4060 Laptop GPU");
    expect(document.querySelector("[role='alert']")?.textContent).toContain("disk full");
    expect(document.body.textContent).not.toContain("Restart Required");
  });

  it("clears the pending hint when returning to the running mode", async () => {
    mockGpu(GPU_REPORT);
    mountTab();
    await settle();

    await changeGpu("low");
    expect(document.body.textContent).toContain("Restart Required");
    buttonNamed("Restart Later").click();
    await settle();

    await changeGpu("high");

    expect(document.body.textContent).not.toContain("Restart Required");
    expect(document.body.textContent).not.toContain("Restart usdbee to apply.");
  });
});
