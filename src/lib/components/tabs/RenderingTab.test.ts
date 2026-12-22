// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, tick, unmount } from "svelte";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { invoke } from "@tauri-apps/api/core";
import type { CameraInfo } from "#lib/stage/types.js";
import { compatState, setBannerEnabled, type CompatReport } from "#lib/state/compatState.svelte.js";
import RenderingTab from "./RenderingTab.svelte";

const CAMERAS: CameraInfo[] = [
  {
    path: "/World/Cam_wide",
    name: "Cam_wide",
    projection: "perspective",
    focal_length: 24,
    horizontal_aperture: 36,
    vertical_aperture: 24,
    clipping_range: [1, 1000],
    world_transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  },
  {
    path: "/World/Cam_unnamed",
    name: "",
    projection: "perspective",
    focal_length: 50,
    horizontal_aperture: 36,
    vertical_aperture: 24,
    clipping_range: null,
    world_transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  },
];

const REPORT: CompatReport = {
  mode: "auto",
  applied: true,
  forced: false,
  reason: "WebKitGTK 2.52 leaks GPU fences with the Debian patch",
  distro_label: "Debian 13",
  nvidia_version: "550.54.14",
  webkit_version: "2.52.0",
  x11: true,
  debian_family: true,
};

const mockedInvoke = vi.mocked(invoke);
let instance: ReturnType<typeof mount> | null = null;

// The rendering groups this test does not exercise still read their props.
const BASE = {
  maxFps: 60,
  renderScale: 1,
  toneMapping: "ACESFilmic",
  toneExposure: 1,
  ambientIntensity: 1,
  dirIntensity: 1,
  shadowsEnabled: true,
  shadowMapSize: 1024,
  shadowMapType: "PCF",
  anisotropy: 8,
  envMapIntensity: 1,
  backgroundColor: "#1e1e1e",
  lightAzimuth: 45,
  lightElevation: 45,
  lightingSource: "auto",
  sceneLightScale: 1,
  lightUnits: "usd",
  transmissionMode: "screen-space",
  transmissionQuality: 1,
  transmissionThickness: 0.5,
  normalMapStrength: 1,
  normalMapFlipGreen: false,
  clearcoatScale: 1,
  clearcoatRoughnessScale: 1,
  roughnessScale: 1,
  metalnessScale: 1,
  udimMipmaps: false,
  shadowBiasScale: 1,
  maxExrSize: 2048,
  saveGraphicsPreferences: () => {},
};

function render(props: Record<string, unknown>): void {
  instance = mount(RenderingTab, { target: document.body, props: { ...BASE, ...props } });
}

function trigger(ariaLabel: string): HTMLButtonElement {
  const found = document.querySelector<HTMLButtonElement>(`.dropdown-trigger[aria-label="${ariaLabel}"]`);
  if (found === null) throw new Error(`no ${ariaLabel} dropdown rendered`);
  return found;
}

function triggerLabel(ariaLabel: string): string {
  return trigger(ariaLabel).querySelector(".dropdown-name")?.textContent ?? "";
}

function triggerDetail(ariaLabel: string): string {
  return trigger(ariaLabel).querySelector(".dropdown-detail")?.textContent ?? "";
}

async function settle(): Promise<void> {
  await tick();
  await tick();
}

async function openMenu(ariaLabel: string): Promise<void> {
  const button = trigger(ariaLabel);
  if (button.getAttribute("aria-expanded") !== "true") {
    button.click();
    await settle();
  }
}

type OptionView = { value: string | undefined; label: string; detail: string | null };

function menuOptions(ariaLabel: string): OptionView[] {
  return [
    ...document.querySelectorAll<HTMLButtonElement>(
      `.dropdown-menu[aria-label="${ariaLabel}"] .dropdown-option`,
    ),
  ].map((option) => ({
    value: option.dataset.value,
    label: option.querySelector(".dropdown-name")?.textContent ?? "",
    detail: option.querySelector(".dropdown-detail")?.textContent ?? null,
  }));
}

async function optionsOf(ariaLabel: string): Promise<OptionView[]> {
  await openMenu(ariaLabel);
  const options = menuOptions(ariaLabel);
  trigger(ariaLabel).click();
  await tick();
  return options;
}

async function choose(ariaLabel: string, value: string | number): Promise<void> {
  await openMenu(ariaLabel);
  const option = document.querySelector<HTMLButtonElement>(
    `.dropdown-menu[aria-label="${ariaLabel}"] [role="option"][data-value="${value}"]`,
  );
  if (option === null) throw new Error(`no ${value} option in ${ariaLabel}`);
  option.click();
  await settle();
}

// The compat group is app-level state: reset it so a previous test cannot
// leave a report or a pending-restart hint behind.
beforeEach(() => {
  mockedInvoke.mockReset();
  mockedInvoke.mockImplementation(async (command: string) =>
    command === "compat_status" ? REPORT : undefined,
  );
  compatState.report = null;
  compatState.storedMode = null;
  compatState.dismissed = false;
  compatState.pendingRestart = false;
  setBannerEnabled(true);
});

afterEach(() => {
  if (instance !== null) unmount(instance);
  instance = null;
  document.body.innerHTML = "";
});

describe("RenderingTab camera picker", () => {
  it("offers the free camera plus one option per stage camera", async () => {
    render({ cameras: CAMERAS, activeCameraPath: null, pickCamera: vi.fn() });
    await settle();

    const options = await optionsOf("Camera");
    expect(options.map((option) => option.value)).toEqual(["free", "/World/Cam_wide", "/World/Cam_unnamed"]);
    // An unnamed prim falls back to its path.
    expect(options.map((option) => option.label)).toEqual(["Free camera", "Cam_wide", "/World/Cam_unnamed"]);
  });

  it("shows the pinned camera, and the free camera when nothing is pinned", async () => {
    render({ cameras: CAMERAS, activeCameraPath: "/World/Cam_wide" });
    await settle();
    expect(triggerLabel("Camera")).toBe("Cam_wide");

    unmount(instance!);
    render({ cameras: CAMERAS, activeCameraPath: null });
    await settle();
    expect(triggerLabel("Camera")).toBe("Free camera");
  });

  it("picks a camera by path and releases with the free entry", async () => {
    const pickCamera = vi.fn(async () => {});
    render({ cameras: CAMERAS, activeCameraPath: null, pickCamera });
    await settle();

    await choose("Camera", "/World/Cam_wide");
    expect(pickCamera).toHaveBeenLastCalledWith("/World/Cam_wide");

    await choose("Camera", "free");
    expect(pickCamera).toHaveBeenLastCalledWith(null);
  });

  it("shows a failed pick under the dropdown and keeps the old camera label", async () => {
    const pickCamera = vi.fn(async () => {
      throw new Error("no stage camera at /World/Nope");
    });
    render({ cameras: CAMERAS, activeCameraPath: "/World/Cam_wide", pickCamera });
    await settle();

    await choose("Camera", "/World/Cam_unnamed");

    expect(document.body.textContent).toContain("no stage camera at /World/Nope");
    expect(triggerLabel("Camera")).toBe("Cam_wide");
  });

  it("says so when the stage has no cameras", async () => {
    render({ cameras: [], activeCameraPath: null, pickCamera: vi.fn() });
    await settle();

    expect((await optionsOf("Camera")).map((option) => option.value)).toEqual(["free"]);
    expect(document.body.textContent).toContain("This stage has no cameras.");
  });
});

function groupNamed(name: string): HTMLElement {
  const groups = [...document.querySelectorAll(".settings-group")] as HTMLElement[];
  const found = groups.find((group) => group.querySelector("h3")?.textContent?.trim() === name);
  if (found === undefined) throw new Error(`no ${name} group rendered`);
  return found;
}

function lightUnitsGroup(): HTMLElement {
  return groupNamed("Lighting Source");
}

describe("RenderingTab light units setting", () => {
  it("offers USD physical and raw legacy options from the bound prop", async () => {
    render({ lightUnits: "raw" });
    await tick();
    expect(lightUnitsGroup().contains(trigger("Light Units"))).toBe(true);

    expect(await optionsOf("Light Units")).toEqual([
      { value: "usd", label: "USD", detail: "Physical units (nits and exposure stops)" },
      { value: "raw", label: "Raw", detail: "Legacy unnormalized intensities" },
    ]);
    expect(triggerLabel("Light Units")).toBe("Raw");
    expect(triggerDetail("Light Units")).toBe("Legacy unnormalized intensities");
  });

  it("defaults to USD physical when no unit prop is supplied", async () => {
    const { lightUnits: _lightUnits, ...withoutUnits } = BASE;
    instance = mount(RenderingTab, { target: document.body, props: withoutUnits });
    await settle();

    expect(triggerLabel("Light Units")).toBe("USD");
  });

  it("saves the preferences when the light units change", async () => {
    const save = vi.fn();
    render({ saveGraphicsPreferences: save });
    await tick();

    await choose("Light Units", "raw");

    expect(triggerLabel("Light Units")).toBe("Raw");
    expect(save).toHaveBeenCalledTimes(1);
  });
});

function materialGroup(): HTMLElement {
  return groupNamed("Materials");
}

describe("RenderingTab material settings", () => {
  it("offers screen-space and opaque transmission, defaulting to screen-space", async () => {
    render({});
    await settle();
    expect(materialGroup().contains(trigger("Glass Materials"))).toBe(true);

    expect(await optionsOf("Glass Materials")).toEqual([
      {
        value: "screen-space",
        label: "Screen-space",
        detail: "Refraction and transparency (default)",
      },
      { value: "opaque", label: "Opaque", detail: "Render glass as opaque; faster" },
    ]);
    expect(triggerLabel("Glass Materials")).toBe("Screen-space");
    expect(triggerDetail("Glass Materials")).toBe("Refraction and transparency (default)");
  });

  it("saves the preferences when the glass mode or a slider changes", async () => {
    const save = vi.fn();
    render({ saveGraphicsPreferences: save });
    await settle();

    await choose("Glass Materials", "opaque");
    expect(save).toHaveBeenCalledTimes(1);

    const sliders = [...materialGroup().querySelectorAll("input[type='range']")] as HTMLInputElement[];
    expect(sliders).toHaveLength(7);
    expect(sliders[0]!.min).toBe("0");
    expect(sliders[0]!.max).toBe("1");
    expect(sliders[0]!.step).toBe("0.05");
    expect(sliders[0]!.value).toBe("0.5");
    expect(sliders[1]!.min).toBe("0.25");
    expect(sliders[1]!.max).toBe("1");
    expect(sliders[1]!.value).toBe("1");
    expect(sliders[2]!.min).toBe("0");
    expect(sliders[2]!.max).toBe("2");
    expect(sliders[2]!.value).toBe("1");

    sliders[0]!.value = "0.25";
    sliders[0]!.dispatchEvent(new Event("input", { bubbles: true }));
    sliders[0]!.dispatchEvent(new Event("change", { bubbles: true }));
    sliders[1]!.value = "0.5";
    sliders[1]!.dispatchEvent(new Event("input", { bubbles: true }));
    sliders[1]!.dispatchEvent(new Event("change", { bubbles: true }));
    sliders[2]!.value = "1.5";
    sliders[2]!.dispatchEvent(new Event("input", { bubbles: true }));
    sliders[2]!.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    expect(save).toHaveBeenCalledTimes(4);
    expect(document.body.textContent).toContain("Glass Thickness: 0.25");
    expect(document.body.textContent).toContain("Transmission Quality: 50%");
    expect(document.body.textContent).toContain("Normal Map Strength: 1.5");
  });

  it("renders the normal flip and material scale controls", async () => {
    const save = vi.fn();
    render({ saveGraphicsPreferences: save });
    const group = materialGroup();

    const checkboxes = [...group.querySelectorAll("input[type='checkbox']")] as HTMLInputElement[];
    expect(checkboxes).toHaveLength(1);
    expect(checkboxes[0]!.checked).toBe(false);
    expect(group.textContent?.replace(/\s+/g, " ")).toContain("Flip Normal Map Green (DirectX)");

    const sliders = [...group.querySelectorAll("input[type='range']")] as HTMLInputElement[];
    expect(sliders).toHaveLength(7);
    const scales = sliders.slice(3);
    expect(scales.map((slider) => [slider.min, slider.max, slider.value])).toEqual([
      ["0", "2", "1"],
      ["0", "2", "1"],
      ["0", "2", "1"],
      ["0", "2", "1"],
    ]);

    checkboxes[0]!.checked = true;
    checkboxes[0]!.dispatchEvent(new Event("change", { bubbles: true }));
    for (const slider of scales) {
      slider.value = "1.5";
      slider.dispatchEvent(new Event("input", { bubbles: true }));
      slider.dispatchEvent(new Event("change", { bubbles: true }));
    }
    await tick();
    expect(save).toHaveBeenCalledTimes(5);
    expect(document.body.textContent).toContain("Clearcoat Scale: 1.5");
    expect(document.body.textContent).toContain("Metalness Scale: 1.5");
  });

  it("renders the Glass Thickness slider under Materials and saves commits", async () => {
    const save = vi.fn();
    render({ saveGraphicsPreferences: save, transmissionThickness: 0.5 });
    await tick();
    const slider = [...materialGroup().querySelectorAll("input[type='range']")].find((input) =>
      input.closest(".slider-field")?.textContent?.includes("Glass Thickness"),
    ) as HTMLInputElement;
    expect(slider).toBeDefined();
    expect(slider.min).toBe("0");
    expect(slider.max).toBe("1");
    expect(slider.step).toBe("0.05");
    expect(slider.value).toBe("0.5");
    expect(document.body.textContent).toContain("Glass Thickness: 0.50");

    slider.value = "0.2";
    slider.dispatchEvent(new Event("input", { bubbles: true }));
    slider.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    expect(save).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Glass Thickness: 0.20");
  });

  it("renders the shadow bias scale slider in the lighting group", async () => {
    const save = vi.fn();
    render({ saveGraphicsPreferences: save });
    const group = groupNamed("Lighting & Exposure");
    const sliders = [...group.querySelectorAll("input[type='range']")] as HTMLInputElement[];
    const slider = sliders.find((input) =>
      input.closest(".slider-field")?.textContent?.includes("Shadow Bias Scale"),
    );
    expect(slider).toBeDefined();
    expect(slider!.min).toBe("0.1");
    expect(slider!.max).toBe("10");
    expect(slider!.value).toBe("1");

    slider!.value = "2";
    slider!.dispatchEvent(new Event("input", { bubbles: true }));
    slider!.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    expect(save).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Shadow Bias Scale: 2.0");
  });

  it("renders the UDIM atlas mipmap toggle in the quality group", async () => {
    const save = vi.fn();
    render({ saveGraphicsPreferences: save });
    const group = groupNamed("Quality & Textures");
    const checkboxes = [...group.querySelectorAll("input[type='checkbox']")] as HTMLInputElement[];
    const checkbox = checkboxes.find((input) =>
      input.closest("label")?.textContent?.includes("UDIM Atlas Mipmaps"),
    );
    expect(checkbox).toBeDefined();
    expect(checkbox!.checked).toBe(false);

    checkbox!.checked = true;
    checkbox!.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("renders the EXR max resolution dropdown and saves changes", async () => {
    const save = vi.fn();
    render({ saveGraphicsPreferences: save, maxExrSize: 4096 });
    await settle();
    expect(groupNamed("Quality & Textures").contains(trigger("EXR Max Resolution"))).toBe(true);

    expect(await optionsOf("EXR Max Resolution")).toEqual([
      { value: "2048", label: "2048 px (Default)", detail: null },
      { value: "4096", label: "4096 px", detail: null },
    ]);
    expect(triggerLabel("EXR Max Resolution")).toBe("4096 px");

    await choose("EXR Max Resolution", "2048");

    expect(triggerLabel("EXR Max Resolution")).toBe("2048 px (Default)");
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("shows the opaque mode when that is the bound value", async () => {
    render({ transmissionMode: "opaque" });
    await tick();

    expect(triggerLabel("Glass Materials")).toBe("Opaque");
    expect(triggerDetail("Glass Materials")).toBe("Render glass as opaque; faster");
  });

  it("offers only the live shadow map types, defaulting to PCF", async () => {
    render({});
    await settle();
    expect(groupNamed("Shadows").contains(trigger("Shadow Type"))).toBe(true);

    expect(await optionsOf("Shadow Type")).toEqual([
      { value: "Basic", label: "Basic", detail: "Hard edges, lowest cost" },
      { value: "PCF", label: "PCF", detail: "Soft edges, balanced default" },
      { value: "VSM", label: "VSM", detail: "Softest, may show light bleeding" },
    ]);
    expect(triggerLabel("Shadow Type")).toBe("PCF");
    expect(triggerDetail("Shadow Type")).toBe("Soft edges, balanced default");
  });
});

describe("RenderingTab option subtitles", () => {
  it("offers lighting sources with details and saves the choice", async () => {
    const save = vi.fn();
    render({ saveGraphicsPreferences: save });
    await settle();
    expect(groupNamed("Lighting Source").contains(trigger("Lighting Source"))).toBe(true);
    expect(groupNamed("Lighting Source").textContent?.replace(/\s+/g, " ")).toMatch(/Source Auto/);

    expect(await optionsOf("Lighting Source")).toEqual([
      {
        value: "auto",
        label: "Auto",
        detail: "Enabled stage lights, else studio rig; studio environment if no dome",
      },
      { value: "scene", label: "Stage Lights Only", detail: "Ignore the studio rig; scene lights only" },
      { value: "studio", label: "Studio Rig Only", detail: "Ignore scene lights; built-in studio rig" },
    ]);
    expect(triggerLabel("Lighting Source")).toBe("Auto");
    expect(triggerDetail("Lighting Source")).toBe(
      "Enabled stage lights, else studio rig; studio environment if no dome",
    );

    await choose("Lighting Source", "scene");
    expect(triggerLabel("Lighting Source")).toBe("Stage Lights Only");
    expect(triggerDetail("Lighting Source")).toBe("Ignore the studio rig; scene lights only");
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("offers tone mapping algorithms with details and saves the choice", async () => {
    const save = vi.fn();
    render({ saveGraphicsPreferences: save, toneMapping: "AgX" });
    await settle();
    expect(groupNamed("Quality & Textures").contains(trigger("Tone Mapping Algorithm"))).toBe(true);

    expect(await optionsOf("Tone Mapping Algorithm")).toEqual([
      { value: "ACESFilmic", label: "ACES Filmic", detail: "Cinematic filmic curve" },
      { value: "AgX", label: "AgX", detail: "Filmic v2, softer highlights" },
      { value: "Reinhard", label: "Reinhard", detail: "Flatter HDR response" },
      { value: "Linear", label: "Linear", detail: "Raw linear output" },
    ]);
    expect(triggerLabel("Tone Mapping Algorithm")).toBe("AgX");
    expect(triggerDetail("Tone Mapping Algorithm")).toBe("Filmic v2, softer highlights");

    await choose("Tone Mapping Algorithm", "Linear");
    expect(triggerLabel("Tone Mapping Algorithm")).toBe("Linear");
    expect(save).toHaveBeenCalledTimes(1);
  });
});

// The compositing dropdown carries the guard's aria label.
function compatTrigger(): HTMLButtonElement {
  return trigger("Hardware compositing");
}

// The report arrives from the IPC mock one microtask after mount.
async function renderCompat(props: Record<string, unknown>): Promise<HTMLButtonElement> {
  render(props);
  await settle();
  return compatTrigger();
}

// The banner preference sits under the compatibility select.
function compatCheckbox(): HTMLInputElement {
  const labels = [...document.querySelectorAll("label")];
  const found = labels.find((label) => label.textContent?.includes("Show the compatibility warning"));
  if (found === undefined) throw new Error("no banner checkbox rendered");
  return found.querySelector("input")!;
}

function compatRestartChip(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".compat-restart");
}

describe("RenderingTab compatibility group", () => {
  it("carries the anchor the compat notice scrolls to", async () => {
    const dropdown = await renderCompat({ cameras: CAMERAS });

    const group = document.getElementById("compat-group")!;
    expect(group).not.toBeNull();
    expect(group.querySelector("h3")!.textContent!.trim()).toBe("Compatibility");
    expect(group.contains(dropdown)).toBe(true);
  });

  it("shows the three modes and the running one", async () => {
    await renderCompat({ cameras: CAMERAS });

    expect(await optionsOf("Hardware compositing")).toEqual([
      { value: "auto", label: "Auto (detect)", detail: null },
      { value: "on", label: "Force on", detail: null },
      { value: "off", label: "Force off", detail: null },
    ]);
    expect(triggerLabel("Hardware compositing")).toBe("Auto (detect)");
  });

  it("shows the reason string verbatim", async () => {
    await renderCompat({ cameras: CAMERAS });

    expect(document.querySelector(".compat-reason")?.textContent).toBe(REPORT.reason);
  });

  it("selects the stored mode, not only the first option", async () => {
    mockedInvoke.mockImplementation(async (command: string) =>
      command === "compat_status" ? { ...REPORT, mode: "off" } : undefined,
    );
    await renderCompat({ cameras: CAMERAS });

    expect(triggerLabel("Hardware compositing")).toBe("Force off");
  });

  it("shows restart-to-apply only when pending, naming the stored mode", async () => {
    await renderCompat({ cameras: CAMERAS });
    expect(document.body.textContent).not.toContain("Restart usdbee to apply");
    unmount(instance!);

    compatState.pendingRestart = true;
    await renderCompat({ cameras: CAMERAS });
    expect(document.body.textContent).toContain("Restart usdbee to apply: Auto (detect)");
  });

  it("names the mode a save stored in the restart hint", async () => {
    await renderCompat({ cameras: CAMERAS });

    await choose("Hardware compositing", "off");

    expect(triggerLabel("Hardware compositing")).toBe("Force off");
    expect(document.body.textContent).toContain("Restart usdbee to apply: Force off");
  });

  it("selecting a mode forwards it to the backend", async () => {
    await renderCompat({ cameras: CAMERAS });

    await choose("Hardware compositing", "off");

    expect(mockedInvoke).toHaveBeenCalledWith("set_compat_pref", { mode: "off" });
  });

  it("announces a rejected mode and keeps the stored one selected", async () => {
    mockedInvoke.mockImplementation(async (command: string) => {
      if (command === "compat_status") return REPORT;
      throw "cannot resolve the config directory";
    });
    await renderCompat({ cameras: CAMERAS });

    await choose("Hardware compositing", "off");

    expect(document.querySelector("[role='alert']")?.textContent).toBe("cannot resolve the config directory");
    expect(triggerLabel("Hardware compositing")).toBe("Auto (detect)");
    expect(compatState.storedMode).toBe("auto");
  });

  it("disables the dropdown and says the guard does not apply off Linux", async () => {
    mockedInvoke.mockImplementation(async (command: string) =>
      command === "compat_status" ? { ...REPORT, webkit_version: "0.0.0" } : undefined,
    );
    const dropdown = await renderCompat({ cameras: CAMERAS });

    expect(dropdown.disabled).toBe(true);
    expect(document.body.textContent).toContain("Not applicable on this platform");
  });

  it("keeps the dropdown usable and the note absent on WebKitGTK", async () => {
    mockedInvoke.mockImplementation(async (command: string) =>
      command === "compat_status" ? { ...REPORT, webkit_version: "2.52.6" } : undefined,
    );
    const dropdown = await renderCompat({ cameras: CAMERAS });

    expect(dropdown.disabled).toBe(false);
    expect(document.body.textContent).not.toContain("Not applicable on this platform");
  });

  it("says so when no report is available yet", async () => {
    mockedInvoke.mockRejectedValue("ipc unavailable");
    render({ cameras: CAMERAS });
    await settle();

    expect(document.body.textContent).toContain("Compatibility status unavailable");
    // No report means no mode: the dropdown has nothing to show and is disabled.
    const dropdown = compatTrigger();
    expect(dropdown.disabled).toBe(true);
    expect(triggerLabel("Hardware compositing")).toBe("Compatibility status unavailable");
  });

  it("offers the banner checkbox, checked while the preference is on", async () => {
    await renderCompat({ cameras: CAMERAS });

    const checkbox = compatCheckbox();
    expect(checkbox.type).toBe("checkbox");
    expect(checkbox.checked).toBe(true);
    expect(checkbox.disabled).toBe(false);
  });

  it("hides the banner at once when the checkbox is cleared", async () => {
    await renderCompat({ cameras: CAMERAS });

    compatCheckbox().click();
    await tick();

    expect(compatState.bannerEnabled).toBe(false);
    expect(compatCheckbox().checked).toBe(false);
  });

  it("shows the checkbox as cleared when the preference is off", async () => {
    setBannerEnabled(false);
    await renderCompat({ cameras: CAMERAS });

    expect(compatCheckbox().checked).toBe(false);
  });

  it("disables the banner checkbox where the guard does not apply", async () => {
    mockedInvoke.mockImplementation(async (command: string) =>
      command === "compat_status" ? { ...REPORT, webkit_version: "0.0.0" } : undefined,
    );
    await renderCompat({ cameras: CAMERAS });

    expect(compatCheckbox().disabled).toBe(true);
  });

  it("renders the restart hint as a warning chip only while pending", async () => {
    await renderCompat({ cameras: CAMERAS });
    expect(compatRestartChip()).toBeNull();
    unmount(instance!);

    compatState.pendingRestart = true;
    await renderCompat({ cameras: CAMERAS });

    const chip = compatRestartChip()!;
    expect(chip.textContent!.trim()).toBe("Restart usdbee to apply: Auto (detect)");
    expect(chip.tagName).toBe("P");
  });
});

function rangeSliders(): HTMLInputElement[] {
  return [...document.querySelectorAll<HTMLInputElement>(".settings-panel input[type='range']")];
}

describe("RenderingTab slider resets", () => {
  it("gives every range slider a reset button with the tooltip", () => {
    render({});
    const sliders = rangeSliders();
    expect(sliders).toHaveLength(16);
    for (const slider of sliders) {
      const field = slider.closest(".slider-field");
      expect(field).not.toBeNull();
      const reset = field!.querySelector<HTMLButtonElement>(".slider-reset");
      expect(reset).not.toBeNull();
      expect(reset!.title).toBe("Reset to defaults");
      expect(reset!.querySelector("svg")).not.toBeNull();
    }
  });

  it("resets a persisted slider to its default and saves preferences", async () => {
    const save = vi.fn();
    render({ saveGraphicsPreferences: save, transmissionQuality: 0.5 });
    const group = materialGroup();
    const slider = [...group.querySelectorAll<HTMLInputElement>("input[type='range']")].find((input) =>
      input.closest(".slider-field")?.textContent?.includes("Transmission Quality"),
    )!;
    expect(slider.value).toBe("0.5");

    slider.closest(".slider-field")!.querySelector<HTMLButtonElement>(".slider-reset")!.click();
    await tick();

    expect(slider.value).toBe("1");
    expect(save).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Transmission Quality: 100%");
  });

  it("resets the persisted Tone Mapping Exposure slider and saves preferences", async () => {
    const save = vi.fn();
    render({ saveGraphicsPreferences: save, toneExposure: 2.5 });
    const group = groupNamed("Lighting & Exposure");
    const slider = group.querySelector<HTMLInputElement>("input[type='range']")!;

    group.querySelector<HTMLButtonElement>(".slider-reset")!.click();
    await tick();

    expect(slider.value).toBe("0.4");
    expect(save).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Tone Mapping Exposure: 0.4");
  });

  it("resets a non-persisted slider without saving preferences", async () => {
    const save = vi.fn();
    render({ saveGraphicsPreferences: save, ambientIntensity: 1.5 });
    const slider = [
      ...groupNamed("Lighting & Exposure").querySelectorAll<HTMLInputElement>("input[type='range']"),
    ].find((input) => input.closest(".slider-field")?.textContent?.includes("Ambient Light Intensity"))!;

    slider.closest(".slider-field")!.querySelector<HTMLButtonElement>(".slider-reset")!.click();
    await tick();

    expect(slider.value).toBe("0.4");
    expect(save).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Ambient Light Intensity: 0.4");
  });

  it("resets the log-mapped scene light scale slider to 1.00", async () => {
    const save = vi.fn();
    render({ saveGraphicsPreferences: save, sceneLightScale: 10 });
    const group = groupNamed("Lighting Source");
    const slider = group.querySelector<HTMLInputElement>("input[type='range']")!;
    expect(slider.value).toBe("1");

    group.querySelector<HTMLButtonElement>(".slider-reset")!.click();
    await tick();

    expect(slider.value).toBe("0");
    expect(save).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Scene Light Scale: ×1.00");
  });
});
