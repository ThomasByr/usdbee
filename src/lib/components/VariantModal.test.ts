// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { flushSync, mount, unmount, tick } from "svelte";
import type { PrimVariantSets } from "#lib/stage/types.js";
import VariantModal from "./VariantModal.svelte";
import variantModalSource from "./VariantModal.svelte?raw";

const mocks = vi.hoisted(() => ({
  inventoryMap: null as {
    set(key: string, value: PrimVariantSets[]): void;
  } | null,
  setVariantSelectionAt: vi.fn(),
  isVariantPrimOverridden: vi.fn((_path: string) => false),
  resetVariantPrim: vi.fn(async () => null as string | null),
  resetAllVariants: vi.fn(async () => null as string | null),
  hasVariantOverrides: vi.fn(() => false),
}));

vi.mock("#lib/stage/stageState.svelte.js", async () => {
  const { SvelteMap } = await import("svelte/reactivity");
  const inventoryMap = new SvelteMap<string, PrimVariantSets[]>();
  inventoryMap.set("items", []);
  mocks.inventoryMap = inventoryMap;
  return {
    stageState: {
      get variantInventory() {
        return inventoryMap.get("items") ?? [];
      },
      setVariantSelectionAt: mocks.setVariantSelectionAt,
      isVariantPrimOverridden: mocks.isVariantPrimOverridden,
      resetVariantPrim: mocks.resetVariantPrim,
      resetAllVariants: mocks.resetAllVariants,
      hasVariantOverrides: mocks.hasVariantOverrides,
    },
  };
});

const inventory: PrimVariantSets[] = [
  {
    path: "/Chair",
    sets: [
      {
        name: "look",
        authored_selection: "wood",
        options: ["wood", "metal", "fabric"],
      },
    ],
  },
  {
    path: "/Table",
    sets: [
      {
        name: "material",
        authored_selection: null,
        options: ["oak", "glass"],
      },
    ],
  },
];

const nestedInventory: PrimVariantSets[] = [
  {
    path: "/standard_shader_ball_scene",
    sets: [
      {
        name: "example_material",
        authored_selection: "plastic",
        options: ["plastic", "gold"],
      },
    ],
  },
  {
    path: "/standard_shader_ball_scene/materials",
    sets: [
      {
        name: "look",
        authored_selection: null,
        options: ["red", "blue"],
      },
    ],
  },
];

const filterInventory: PrimVariantSets[] = [
  {
    path: "/standard_shader_ball_scene",
    sets: [
      {
        name: "example_material",
        authored_selection: "gold",
        options: ["plastic", "gold", "bubblegum"],
      },
      {
        name: "scene_lights",
        authored_selection: null,
        options: ["day", "night"],
      },
    ],
  },
  {
    path: "/standard_shader_ball_scene/materials",
    sets: [
      {
        name: "look",
        authored_selection: "red",
        options: ["red", "blue"],
      },
    ],
  },
  {
    path: "/props/chair",
    sets: [
      {
        name: "fabric",
        authored_selection: "linen",
        options: ["linen", "leather"],
      },
    ],
  },
];

let instance: ReturnType<typeof mount> | null = null;
let onClose: Mock<() => void>;

function setInventory(items: PrimVariantSets[]) {
  mocks.inventoryMap!.set("items", items);
}

beforeEach(() => {
  setInventory(structuredClone(inventory));
  mocks.setVariantSelectionAt.mockReset().mockResolvedValue(null);
  mocks.isVariantPrimOverridden.mockReset().mockReturnValue(false);
  mocks.resetVariantPrim.mockReset().mockResolvedValue(null);
  mocks.resetAllVariants.mockReset().mockResolvedValue(null);
  mocks.hasVariantOverrides.mockReset().mockReturnValue(false);
  onClose = vi.fn();
});

afterEach(() => {
  if (instance !== null) unmount(instance);
  instance = null;
  document.body.innerHTML = "";
});

function open() {
  instance = mount(VariantModal, { target: document.body, props: { onClose } });
}

async function settle() {
  await Promise.resolve();
  await tick();
}

function prim(path: string): HTMLElement {
  const section = [...document.querySelectorAll<HTMLElement>(".variant-modal-prim")].find(
    (el) => el.querySelector(".variant-modal-path")?.textContent?.trim() === path,
  );
  expect(section).toBeDefined();
  return section!;
}

function sectionToggle(path: string): HTMLButtonElement {
  const toggle = prim(path).querySelector<HTMLButtonElement>(".variant-modal-prim-toggle");
  expect(toggle).not.toBeNull();
  return toggle!;
}

function sectionRegion(path: string): HTMLElement {
  const id = sectionToggle(path).getAttribute("aria-controls");
  expect(id).toBeTruthy();
  const region = document.getElementById(id!);
  expect(region).not.toBeNull();
  return region!;
}

function setRow(path: string, name: string): HTMLElement {
  const row = [...prim(path).querySelectorAll<HTMLElement>(".variant-modal-set")].find(
    (el) => el.querySelector(".variant-modal-set-name")?.textContent?.trim() === name,
  );
  expect(row).toBeDefined();
  return row!;
}

function option(path: string, name: string, label: string): HTMLButtonElement {
  const row = setRow(path, name);
  const button = [...row.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
    (el) => el.textContent?.trim() === label,
  );
  expect(button).toBeDefined();
  return button!;
}

function filterInput(): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>(".variant-modal-filter-input");
  expect(input).not.toBeNull();
  return input!;
}

function resetAllButton(): HTMLButtonElement {
  const button = document.querySelector<HTMLButtonElement>(".variant-modal-reset-all");
  expect(button).not.toBeNull();
  return button!;
}

function primResetButton(path: string): HTMLButtonElement {
  const button = prim(path).querySelector<HTMLButtonElement>(".variant-modal-prim-reset");
  expect(button).not.toBeNull();
  return button!;
}

async function setFilter(value: string) {
  const input = filterInput();
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
}

function visiblePaths(): string[] {
  return [...document.querySelectorAll(".variant-modal-prim .variant-modal-path")].map(
    (el) => el.textContent?.trim() ?? "",
  );
}

function visibleOptionLabels(path: string, name: string): string[] {
  return [...setRow(path, name).querySelectorAll<HTMLButtonElement>('[role="radio"]')].map(
    (el) => el.textContent?.trim() ?? "",
  );
}

describe("VariantModal rendering", () => {
  it("groups variant sets by prim path and shows the current selection", async () => {
    open();
    await tick();

    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.querySelector("h3")?.textContent).toBe("Variants");

    const paths = [...document.querySelectorAll(".variant-modal-path")].map((el) => el.textContent?.trim());
    expect(paths).toEqual(["/Chair", "/Table"]);

    const wood = option("/Chair", "look", "wood");
    const metal = option("/Chair", "look", "metal");
    expect(wood.getAttribute("role")).toBe("radio");
    expect(wood.getAttribute("aria-checked")).toBe("true");
    expect(wood.classList.contains("selected")).toBe(true);
    expect(wood.querySelector(".variant-modal-mark")).not.toBeNull();
    expect(metal.getAttribute("aria-checked")).toBe("false");
    expect(metal.classList.contains("selected")).toBe(false);
    expect(metal.querySelector(".variant-modal-mark")).toBeNull();

    expect(setRow("/Chair", "look").querySelector('[role="radiogroup"]')).not.toBeNull();

    const none = option("/Table", "material", "(none)");
    expect(none.getAttribute("aria-checked")).toBe("true");
    expect(none.classList.contains("selected")).toBe(true);
    expect(none.querySelector(".variant-modal-mark")).not.toBeNull();
  });

  it("renders a safe empty message when there is no inventory", async () => {
    setInventory([]);
    open();
    await tick();

    const body = document.querySelector(".variant-modal-body")!;
    expect(body.textContent).toContain("no variant");
    expect(body.querySelector('[role="radiogroup"]')).toBeNull();
    expect(document.querySelector(".variant-modal-filter-input")).toBeNull();
    expect(resetAllButton().disabled).toBe(true);
  });
});

describe("VariantModal prim sections", () => {
  it("expands root-level prims and collapses nested prims by default", async () => {
    setInventory(structuredClone(nestedInventory));
    open();
    await tick();

    const rootToggle = sectionToggle("/standard_shader_ball_scene");
    const nestedToggle = sectionToggle("/standard_shader_ball_scene/materials");
    expect(rootToggle.getAttribute("aria-expanded")).toBe("true");
    expect(nestedToggle.getAttribute("aria-expanded")).toBe("false");

    const rootRegion = sectionRegion("/standard_shader_ball_scene");
    const nestedRegion = sectionRegion("/standard_shader_ball_scene/materials");
    expect(rootRegion.hidden).toBe(false);
    expect(nestedRegion.hidden).toBe(true);
    expect(rootToggle.getAttribute("aria-controls")).not.toBe(nestedToggle.getAttribute("aria-controls"));
    expect(rootRegion.getAttribute("role")).toBe("region");

    expect(rootToggle.querySelector(".variant-modal-chevron")?.classList.contains("expanded")).toBe(true);
    expect(nestedToggle.querySelector(".variant-modal-chevron")?.classList.contains("expanded")).toBe(false);
    expect(visibleOptionLabels("/standard_shader_ball_scene", "example_material")).toEqual([
      "(none)",
      "plastic",
      "gold",
    ]);
  });

  it("toggles a section and rotates its chevron when its header is clicked", async () => {
    setInventory(structuredClone(nestedInventory));
    open();
    await tick();

    const nestedToggle = sectionToggle("/standard_shader_ball_scene/materials");
    nestedToggle.click();
    await tick();

    expect(nestedToggle.getAttribute("aria-expanded")).toBe("true");
    expect(sectionRegion("/standard_shader_ball_scene/materials").hidden).toBe(false);
    expect(nestedToggle.querySelector(".variant-modal-chevron")?.classList.contains("expanded")).toBe(true);

    const rootToggle = sectionToggle("/standard_shader_ball_scene");
    rootToggle.click();
    await tick();
    expect(rootToggle.getAttribute("aria-expanded")).toBe("false");
    expect(sectionRegion("/standard_shader_ball_scene").hidden).toBe(true);
    expect(rootToggle.querySelector(".variant-modal-chevron")?.classList.contains("expanded")).toBe(false);
  });

  it("updates sections when inventory changes while open and an open prim disappears", async () => {
    setInventory(structuredClone(nestedInventory));
    open();
    await tick();

    sectionToggle("/standard_shader_ball_scene/materials").click();
    await tick();
    expect(sectionRegion("/standard_shader_ball_scene/materials").hidden).toBe(false);

    setInventory(structuredClone([nestedInventory[0]]));
    flushSync();
    await tick();

    expect(visiblePaths()).toEqual(["/standard_shader_ball_scene"]);
    expect(document.querySelector(".variant-modal-path")?.textContent?.trim()).toBe(
      "/standard_shader_ball_scene",
    );
    expect(document.querySelector('[role="radiogroup"]')).not.toBeNull();
  });
});

describe("VariantModal filter", () => {
  it("renders a filter input above the scrollable body with a label and placeholder", async () => {
    open();
    await tick();

    const input = filterInput();
    expect(input.getAttribute("placeholder")).toBe("Filter prims or variants...");
    expect(input.getAttribute("aria-label")).toBeTruthy();
    const body = document.querySelector(".variant-modal-body")!;
    expect(body.contains(input)).toBe(false);
    expect(document.querySelector(".variant-modal-content, [role='dialog']")!.contains(input)).toBe(true);
  });

  it("filters by prim path case-insensitively and shows all sets and options", async () => {
    setInventory(structuredClone(filterInventory));
    open();
    await tick();

    await setFilter("MATERIALS");

    expect(visiblePaths()).toEqual(["/standard_shader_ball_scene/materials"]);
    expect(sectionToggle("/standard_shader_ball_scene/materials").getAttribute("aria-expanded")).toBe("true");
    expect(sectionRegion("/standard_shader_ball_scene/materials").hidden).toBe(false);
    expect(visibleOptionLabels("/standard_shader_ball_scene/materials", "look")).toEqual([
      "(none)",
      "red",
      "blue",
    ]);

    await setFilter("standard");
    expect(visiblePaths()).toEqual(["/standard_shader_ball_scene", "/standard_shader_ball_scene/materials"]);
    expect(visibleOptionLabels("/standard_shader_ball_scene", "scene_lights")).toEqual([
      "(none)",
      "day",
      "night",
    ]);
    expect(visibleOptionLabels("/standard_shader_ball_scene/materials", "look")).toEqual([
      "(none)",
      "red",
      "blue",
    ]);
  });

  it("filters by set name and shows all options for matching sets", async () => {
    setInventory(structuredClone(filterInventory));
    open();
    await tick();

    await setFilter("SCENE_LIGHTS");

    expect(visiblePaths()).toEqual(["/standard_shader_ball_scene"]);
    const setNames = [...prim("/standard_shader_ball_scene").querySelectorAll(".variant-modal-set-name")].map(
      (el) => el.textContent?.trim(),
    );
    expect(setNames).toEqual(["scene_lights"]);
    expect(visibleOptionLabels("/standard_shader_ball_scene", "scene_lights")).toEqual([
      "(none)",
      "day",
      "night",
    ]);
  });

  it("filters by option name to only matching chips while keeping the selection marker", async () => {
    setInventory(structuredClone(filterInventory));
    open();
    await tick();

    await setFilter("GoLd");

    expect(visiblePaths()).toEqual(["/standard_shader_ball_scene"]);
    expect(visibleOptionLabels("/standard_shader_ball_scene", "example_material")).toEqual(["gold"]);
    const gold = option("/standard_shader_ball_scene", "example_material", "gold");
    expect(gold.getAttribute("aria-checked")).toBe("true");
    expect(gold.classList.contains("selected")).toBe(true);
    expect(gold.querySelector(".variant-modal-mark")).not.toBeNull();

    await setFilter("bub");
    // The selected chip stays visible and checked even when it does not match.
    expect(visibleOptionLabels("/standard_shader_ball_scene", "example_material")).toEqual([
      "gold",
      "bubblegum",
    ]);
    const selectedGold = option("/standard_shader_ball_scene", "example_material", "gold");
    expect(selectedGold.getAttribute("aria-checked")).toBe("true");
    expect(selectedGold.classList.contains("selected")).toBe(true);
    option("/standard_shader_ball_scene", "example_material", "bubblegum").click();
    await tick();
    expect(mocks.setVariantSelectionAt).toHaveBeenCalledWith(
      "/standard_shader_ball_scene",
      "example_material",
      "bubblegum",
    );
  });

  it("auto-expands a section that was collapsed before filtering and restores defaults on clear", async () => {
    setInventory(structuredClone(filterInventory));
    open();
    await tick();

    const rootToggle = sectionToggle("/standard_shader_ball_scene");
    rootToggle.click();
    await tick();
    expect(rootToggle.getAttribute("aria-expanded")).toBe("false");

    await setFilter("example_material");
    const filteredToggle = sectionToggle("/standard_shader_ball_scene");
    expect(filteredToggle.getAttribute("aria-expanded")).toBe("true");
    expect(sectionRegion("/standard_shader_ball_scene").hidden).toBe(false);

    await setFilter("");
    expect(sectionToggle("/standard_shader_ball_scene").getAttribute("aria-expanded")).toBe("true");
    expect(sectionToggle("/standard_shader_ball_scene/materials").getAttribute("aria-expanded")).toBe(
      "false",
    );
  });

  it("hides prims with no matches and restores defaults after clearing the filter", async () => {
    setInventory(structuredClone(filterInventory));
    open();
    await tick();

    await setFilter("nomatch_xyz");
    expect(visiblePaths()).toEqual([]);
    expect(document.querySelector(".variant-modal-body")!.textContent).toContain("No matching");

    await setFilter("look");
    expect(visiblePaths()).toEqual(["/standard_shader_ball_scene/materials"]);
    expect(sectionToggle("/standard_shader_ball_scene/materials").getAttribute("aria-expanded")).toBe("true");

    await setFilter("");
    expect(visiblePaths()).toEqual([
      "/standard_shader_ball_scene",
      "/standard_shader_ball_scene/materials",
      "/props/chair",
    ]);
    expect(sectionToggle("/standard_shader_ball_scene").getAttribute("aria-expanded")).toBe("true");
    expect(sectionToggle("/standard_shader_ball_scene/materials").getAttribute("aria-expanded")).toBe(
      "false",
    );
    expect(sectionRegion("/standard_shader_ball_scene/materials").hidden).toBe(true);
    const red = document.querySelector<HTMLElement>(
      '.variant-modal-option[aria-checked="true"] .variant-modal-mark',
    );
    expect(red).not.toBeNull();
  });
});

describe("VariantModal option styling", () => {
  it("keeps the selected accent tint and border on hover", () => {
    expect(variantModalSource).toMatch(/\.variant-modal-option\.selected:hover:not\(:disabled\)/);
  });
});

describe("VariantModal keyboard navigation", () => {
  it("uses roving tabindex within each radiogroup", async () => {
    open();
    await tick();

    const wood = option("/Chair", "look", "wood");
    expect(wood.tabIndex).toBe(0);
    for (const label of ["(none)", "metal", "fabric"]) {
      expect(option("/Chair", "look", label).tabIndex).toBe(-1);
    }

    expect(option("/Table", "material", "(none)").tabIndex).toBe(0);
    expect(option("/Table", "material", "oak").tabIndex).toBe(-1);
  });

  it("falls back to the first option when the selection is not listed", async () => {
    setInventory([
      {
        path: "/Lamp",
        sets: [{ name: "shade", authored_selection: "missing", options: ["cream", "dark"] }],
      },
    ]);
    open();
    await tick();

    expect(option("/Lamp", "shade", "(none)").tabIndex).toBe(0);
    expect(option("/Lamp", "shade", "cream").tabIndex).toBe(-1);
  });

  it("moves focus and selects with arrow keys, Home and End", async () => {
    open();
    await tick();

    const wood = option("/Chair", "look", "wood");
    const metal = option("/Chair", "look", "metal");
    const fabric = option("/Chair", "look", "fabric");
    const none = option("/Chair", "look", "(none)");

    wood.focus();
    wood.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await settle();
    expect(document.activeElement).toBe(metal);
    expect(mocks.setVariantSelectionAt).toHaveBeenLastCalledWith("/Chair", "look", "metal");

    metal.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await settle();
    expect(document.activeElement).toBe(fabric);
    expect(mocks.setVariantSelectionAt).toHaveBeenLastCalledWith("/Chair", "look", "fabric");

    fabric.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await settle();
    expect(document.activeElement).toBe(none);
    expect(mocks.setVariantSelectionAt).toHaveBeenLastCalledWith("/Chair", "look", null);

    none.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    await settle();
    expect(document.activeElement).toBe(fabric);

    fabric.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    await settle();
    expect(document.activeElement).toBe(none);

    none.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    await settle();
    expect(document.activeElement).toBe(fabric);

    fabric.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    await settle();
    expect(document.activeElement).toBe(metal);
  });

  it("navigates the filtered option subset", async () => {
    setInventory([
      {
        path: "/Chair",
        sets: [{ name: "look", authored_selection: "wood", options: ["wood", "metal", "wood-grain"] }],
      },
    ]);
    open();
    await tick();

    await setFilter("wood");
    const wood = option("/Chair", "look", "wood");
    const grain = option("/Chair", "look", "wood-grain");
    expect(wood.tabIndex).toBe(0);
    expect(grain.tabIndex).toBe(-1);

    wood.focus();
    wood.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await settle();
    expect(document.activeElement).toBe(grain);
    expect(mocks.setVariantSelectionAt).toHaveBeenLastCalledWith("/Chair", "look", "wood-grain");
  });

  it("ignores navigation while the set is pending and disabled", async () => {
    let resolve!: (value: string | null) => void;
    mocks.setVariantSelectionAt.mockImplementation(
      () =>
        new Promise<string | null>((r) => {
          resolve = r;
        }),
    );
    open();
    await tick();

    const wood = option("/Chair", "look", "wood");
    wood.click();
    await tick();

    wood.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await tick();
    expect(mocks.setVariantSelectionAt).toHaveBeenCalledTimes(1);
    expect(document.activeElement).not.toBe(option("/Chair", "look", "metal"));

    resolve(null);
    await settle();
  });
});

describe("VariantModal selection", () => {
  it("calls setVariantSelectionAt with exact path, set and option", async () => {
    open();
    await tick();

    option("/Chair", "look", "metal").click();
    await tick();

    expect(mocks.setVariantSelectionAt).toHaveBeenCalledWith("/Chair", "look", "metal");
  });

  it("passes null for the (none) option", async () => {
    open();
    await tick();

    option("/Chair", "look", "(none)").click();
    await tick();

    expect(mocks.setVariantSelectionAt).toHaveBeenCalledWith("/Chair", "look", null);
  });

  it("shows the backend error inline and clears it after a successful selection", async () => {
    mocks.setVariantSelectionAt
      .mockResolvedValueOnce("invalid variant selection")
      .mockResolvedValueOnce(null);
    open();
    await tick();

    option("/Chair", "look", "metal").click();
    await settle();

    const row = setRow("/Chair", "look");
    expect(row.querySelector(".variant-modal-error")?.textContent).toContain("invalid variant selection");
    expect(setRow("/Table", "material").querySelector(".variant-modal-error")).toBeNull();

    option("/Chair", "look", "fabric").click();
    await settle();

    expect(setRow("/Chair", "look").querySelector(".variant-modal-error")).toBeNull();
  });

  it("disables the pending set's options until the call resolves", async () => {
    let resolve!: (value: string | null) => void;
    mocks.setVariantSelectionAt.mockImplementation(
      () =>
        new Promise<string | null>((r) => {
          resolve = r;
        }),
    );
    open();
    await tick();

    option("/Chair", "look", "metal").click();
    await tick();

    const pendingRow = setRow("/Chair", "look");
    for (const button of pendingRow.querySelectorAll<HTMLButtonElement>('[role="radio"]')) {
      expect(button.disabled).toBe(true);
    }
    expect(option("/Table", "material", "oak").disabled).toBe(false);

    pendingRow.querySelector<HTMLButtonElement>('[role="radio"]')!.click();
    await tick();
    expect(mocks.setVariantSelectionAt).toHaveBeenCalledTimes(1);

    resolve(null);
    await settle();

    for (const button of pendingRow.querySelectorAll<HTMLButtonElement>('[role="radio"]')) {
      expect(button.disabled).toBe(false);
    }
  });
});

describe("VariantModal reset", () => {
  it("disables per-prim reset when unchanged and resets a nested prim without toggling it", async () => {
    setInventory(structuredClone(nestedInventory));
    mocks.isVariantPrimOverridden.mockImplementation(
      (path: string) => path === "/standard_shader_ball_scene/materials",
    );
    open();
    await tick();

    expect(primResetButton("/standard_shader_ball_scene").disabled).toBe(true);
    const rootButton = primResetButton("/standard_shader_ball_scene");
    expect(rootButton.title).toBe("Reset /standard_shader_ball_scene to defaults");

    const nestedButton = primResetButton("/standard_shader_ball_scene/materials");
    expect(nestedButton.disabled).toBe(false);
    const nestedToggle = sectionToggle("/standard_shader_ball_scene/materials");
    expect(nestedToggle.getAttribute("aria-expanded")).toBe("false");

    nestedButton.click();
    await settle();

    expect(mocks.resetVariantPrim).toHaveBeenCalledWith("/standard_shader_ball_scene/materials");
    expect(nestedToggle.getAttribute("aria-expanded")).toBe("false");
    expect(nestedButton.disabled).toBe(false);
  });

  it("resets all variants, disables Reset all when clean, and handles errors and pending", async () => {
    let resolveReset!: (value: string | null) => void;
    mocks.hasVariantOverrides.mockReturnValue(true);
    mocks.resetAllVariants.mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          resolveReset = resolve;
        }),
    );
    open();
    await tick();

    const button = resetAllButton();
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-label")).toBe("Reset all variants to defaults");
    expect(button.title).toBe("Reset all variants to defaults");

    button.click();
    button.click();
    await tick();

    expect(mocks.resetAllVariants).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);
    expect(primResetButton("/Chair").disabled).toBe(true);

    mocks.hasVariantOverrides.mockReturnValue(false);
    resolveReset("reset failed on /Chair");
    await settle();

    expect(document.querySelector(".variant-modal-reset-error")?.textContent).toContain(
      "reset failed on /Chair",
    );
    expect(button.disabled).toBe(true);
  });

  it("prevents duplicate per-prim resets while pending and shows the backend error", async () => {
    let resolveReset!: (value: string | null) => void;
    mocks.isVariantPrimOverridden.mockReturnValue(true);
    mocks.resetVariantPrim.mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          resolveReset = resolve;
        }),
    );
    mocks.hasVariantOverrides.mockReturnValue(true);
    open();
    await tick();

    const button = primResetButton("/Chair");
    button.click();
    button.click();
    await tick();

    expect(mocks.resetVariantPrim).toHaveBeenCalledTimes(1);
    expect(mocks.resetVariantPrim).toHaveBeenCalledWith("/Chair");
    expect(button.disabled).toBe(true);
    expect(resetAllButton().disabled).toBe(true);

    resolveReset("prim not found: /Chair");
    await settle();

    expect(document.querySelector(".variant-modal-reset-error")?.textContent).toContain(
      "prim not found: /Chair",
    );
    expect(button.disabled).toBe(false);
  });
});

describe("VariantModal closing", () => {
  it("invokes onClose from the close button", async () => {
    open();
    await tick();

    document.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("invokes onClose on Escape and backdrop click", async () => {
    open();
    await tick();

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(onClose).toHaveBeenCalledTimes(1);

    document.querySelector<HTMLElement>(".modal-overlay")!.click();
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
