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

function render(props: Record<string, unknown>) {
  instance = mount(RenderingTab, { target: document.body, props: { ...BASE, ...props } });
  return document.querySelector("select") as HTMLSelectElement;
}

async function choose(select: HTMLSelectElement, value: string) {
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await tick();
  await tick();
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
  it("offers the free camera plus one option per stage camera", () => {
    const select = render({ cameras: CAMERAS, activeCameraPath: null, pickCamera: vi.fn() });

    expect([...select.options].map((option) => option.value)).toEqual([
      "free",
      "/World/Cam_wide",
      "/World/Cam_unnamed",
    ]);
    // An unnamed prim falls back to its path.
    expect([...select.options].map((option) => option.textContent)).toEqual([
      "Free camera",
      "Cam_wide",
      "/World/Cam_unnamed",
    ]);
  });

  it("shows the pinned camera, and the free camera when nothing is pinned", () => {
    expect(render({ cameras: CAMERAS, activeCameraPath: "/World/Cam_wide" }).value).toBe("/World/Cam_wide");
    unmount(instance!);
    expect(render({ cameras: CAMERAS, activeCameraPath: null }).value).toBe("free");
  });

  it("picks a camera by path and releases with the free entry", async () => {
    const pickCamera = vi.fn(async () => {});
    const select = render({ cameras: CAMERAS, activeCameraPath: null, pickCamera });

    await choose(select, "/World/Cam_wide");
    expect(pickCamera).toHaveBeenLastCalledWith("/World/Cam_wide");

    await choose(select, "free");
    expect(pickCamera).toHaveBeenLastCalledWith(null);
  });

  it("shows a failed pick under the select and puts the old value back", async () => {
    const pickCamera = vi.fn(async () => {
      throw new Error("no stage camera at /World/Nope");
    });
    const select = render({ cameras: CAMERAS, activeCameraPath: "/World/Cam_wide", pickCamera });

    await choose(select, "/World/Cam_unnamed");

    expect(document.body.textContent).toContain("no stage camera at /World/Nope");
    expect(select.value).toBe("/World/Cam_wide");
  });

  it("says so when the stage has no cameras", () => {
    const select = render({ cameras: [], activeCameraPath: null, pickCamera: vi.fn() });

    expect([...select.options].map((option) => option.value)).toEqual(["free"]);
    expect(document.body.textContent).toContain("This stage has no cameras.");
  });
});

function groupNamed(name: string): HTMLElement {
  const groups = [...document.querySelectorAll(".settings-group")] as HTMLElement[];
  const found = groups.find((group) => group.querySelector("h3")?.textContent?.trim() === name);
  if (found === undefined) throw new Error(`no ${name} group rendered`);
  return found;
}

function lightUnitsSelect(): HTMLSelectElement {
  const group = groupNamed("Lighting Source");
  const label = [...group.querySelectorAll("label")].find((entry) =>
    entry.textContent?.includes("Light Units"),
  );
  const select = label?.querySelector("select") as HTMLSelectElement | null;
  if (select === null) throw new Error("no Light Units select rendered");
  return select;
}

describe("RenderingTab light units setting", () => {
  it("offers USD physical and raw legacy options from the bound prop", async () => {
    render({ lightUnits: "raw" });
    await tick();
    const select = lightUnitsSelect();

    expect([...select.options].map((option) => option.value)).toEqual(["usd", "raw"]);
    expect([...select.options].map((option) => option.textContent)).toEqual([
      "USD (physical)",
      "Raw (legacy)",
    ]);
    expect(select.value).toBe("raw");
  });

  it("defaults to USD physical when no unit prop is supplied", () => {
    const { lightUnits: _lightUnits, ...withoutUnits } = BASE;
    instance = mount(RenderingTab, { target: document.body, props: withoutUnits });

    expect(lightUnitsSelect().value).toBe("usd");
  });

  it("saves the preferences when the light units change", async () => {
    const save = vi.fn();
    render({ saveGraphicsPreferences: save });
    await tick();
    const select = lightUnitsSelect();

    await choose(select, "raw");

    expect(select.value).toBe("raw");
    expect(save).toHaveBeenCalledTimes(1);
  });
});

function materialGroup(): HTMLElement {
  return groupNamed("Materials");
}

describe("RenderingTab material settings", () => {
  it("offers screen-space and opaque transmission, defaulting to screen-space", () => {
    render({});
    const select = materialGroup().querySelector("select") as HTMLSelectElement;

    expect([...select.options].map((option) => option.value)).toEqual(["screen-space", "opaque"]);
    expect(select.value).toBe("screen-space");
  });

  it("saves the preferences when the glass mode or a slider changes", async () => {
    const save = vi.fn();
    render({ saveGraphicsPreferences: save });
    const select = materialGroup().querySelector("select") as HTMLSelectElement;

    await choose(select, "opaque");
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

  it("renders the EXR max resolution select and saves changes", async () => {
    const save = vi.fn();
    render({ saveGraphicsPreferences: save, maxExrSize: 4096 });
    await tick();
    const group = groupNamed("Quality & Textures");
    const label = [...group.querySelectorAll("label")].find((entry) =>
      entry.textContent?.includes("EXR Max Resolution"),
    );
    const select = label?.querySelector("select") as HTMLSelectElement | null;
    if (select === null || select === undefined) throw new Error("no EXR Max Resolution select rendered");

    expect([...select.options].map((option) => option.value)).toEqual(["2048", "4096"]);
    expect(select.value).toBe("4096");

    await choose(select, "2048");

    expect(select.value).toBe("2048");
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("shows the opaque mode when that is the bound value", async () => {
    render({ transmissionMode: "opaque" });
    await tick();
    const select = materialGroup().querySelector("select") as HTMLSelectElement;

    expect(select.value).toBe("opaque");
  });

  it("offers only the live shadow map types, defaulting to PCF", async () => {
    render({});
    await tick();
    const label = [...groupNamed("Shadows").querySelectorAll("label")].find((entry) =>
      entry.textContent?.includes("Shadow Type"),
    );
    const select = label?.querySelector("select") as HTMLSelectElement | null;
    if (select === null) throw new Error("no Shadow Type select rendered");

    expect([...select.options].map((option) => option.value)).toEqual(["Basic", "PCF", "VSM"]);
    expect(select.value).toBe("PCF");
  });
});

// The compositing select is the only one that offers "Force on".
function compatSelect() {
  const selects = [...document.querySelectorAll("select")] as HTMLSelectElement[];
  const found = selects.find((select) =>
    [...select.options].some((option) => option.textContent === "Force on"),
  );
  if (found === undefined) throw new Error("no compatibility select rendered");
  return found;
}

// The report arrives from the IPC mock one microtask after mount.
async function renderCompat(props: Record<string, unknown>) {
  render(props);
  await tick();
  await tick();
  return compatSelect();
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
    await renderCompat({ cameras: CAMERAS });

    const group = document.getElementById("compat-group")!;
    expect(group).not.toBeNull();
    expect(group.querySelector("h3")!.textContent!.trim()).toBe("Compatibility");
    expect(group.contains(compatSelect())).toBe(true);
  });

  it("shows the three modes and the running one", async () => {
    const select = await renderCompat({ cameras: CAMERAS });

    expect([...select.options].map((option) => option.value)).toEqual(["auto", "on", "off"]);
    expect([...select.options].map((option) => option.textContent)).toEqual([
      "Auto (detect)",
      "Force on",
      "Force off",
    ]);
    expect(select.value).toBe("auto");
  });

  it("shows the reason string verbatim", async () => {
    await renderCompat({ cameras: CAMERAS });

    expect(document.querySelector(".compat-reason")?.textContent).toBe(REPORT.reason);
  });

  it("selects the stored mode, not only the first option", async () => {
    mockedInvoke.mockImplementation(async (command: string) =>
      command === "compat_status" ? { ...REPORT, mode: "off" } : undefined,
    );
    const select = await renderCompat({ cameras: CAMERAS });

    expect(select.value).toBe("off");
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
    const select = await renderCompat({ cameras: CAMERAS });

    await choose(select, "off");

    expect(select.value).toBe("off");
    expect(document.body.textContent).toContain("Restart usdbee to apply: Force off");
  });

  it("selecting a mode forwards it to the backend", async () => {
    const select = await renderCompat({ cameras: CAMERAS });

    await choose(select, "off");

    expect(mockedInvoke).toHaveBeenCalledWith("set_compat_pref", { mode: "off" });
  });

  it("announces a rejected mode and keeps the stored one selected", async () => {
    mockedInvoke.mockImplementation(async (command: string) => {
      if (command === "compat_status") return REPORT;
      throw "cannot resolve the config directory";
    });
    const select = await renderCompat({ cameras: CAMERAS });

    await choose(select, "off");

    expect(document.querySelector("[role='alert']")?.textContent).toBe("cannot resolve the config directory");
    expect(select.value).toBe("auto");
  });

  it("disables the select and says the guard does not apply off Linux", async () => {
    mockedInvoke.mockImplementation(async (command: string) =>
      command === "compat_status" ? { ...REPORT, webkit_version: "0.0.0" } : undefined,
    );
    const select = await renderCompat({ cameras: CAMERAS });

    expect(select.disabled).toBe(true);
    expect(document.body.textContent).toContain("Not applicable on this platform");
  });

  it("keeps the select usable and the note absent on WebKitGTK", async () => {
    mockedInvoke.mockImplementation(async (command: string) =>
      command === "compat_status" ? { ...REPORT, webkit_version: "2.52.6" } : undefined,
    );
    const select = await renderCompat({ cameras: CAMERAS });

    expect(select.disabled).toBe(false);
    expect(document.body.textContent).not.toContain("Not applicable on this platform");
  });

  it("says so when no report is available yet", async () => {
    mockedInvoke.mockRejectedValue("ipc unavailable");
    render({ cameras: CAMERAS });
    await tick();
    await tick();

    expect(document.body.textContent).toContain("Compatibility status unavailable");
    // No report means no mode: the select has nothing to show.
    const select = document.querySelector("select[disabled]") as HTMLSelectElement;
    expect(select.value).toBe("");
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
