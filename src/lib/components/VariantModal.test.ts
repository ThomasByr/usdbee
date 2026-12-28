import { describe, expect, it, vi } from "vitest";
import type { PrimVariantSets, VariantSetInfo } from "#lib/stage/types.js";
import {
  buildVisiblePrims,
  defaultExpanded,
  isExpanded,
  isRootPrim,
  keyOf,
  nextOptionIndex,
  optionsOf,
  resetOverridesOnFilterChange,
  selectedIndex,
  toggleSection,
} from "#lib/stage/variantFilter.js";
import { createVariantState } from "./variantState.svelte.js";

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

const look = (name = "look"): VariantSetInfo => ({ name, authored_selection: null, options: [] });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("variantFilter", () => {
  it("returns no visible prims for an empty inventory", () => {
    expect(buildVisiblePrims([], "")).toEqual([]);
  });

  it("expands root-level prims and collapses nested prims by default", () => {
    expect(isRootPrim("/standard_shader_ball_scene")).toBe(true);
    expect(isRootPrim("/standard_shader_ball_scene/materials")).toBe(false);

    expect(defaultExpanded("/standard_shader_ball_scene", "")).toBe(true);
    expect(defaultExpanded("/standard_shader_ball_scene/materials", "")).toBe(false);

    expect(isExpanded("/standard_shader_ball_scene", "", {})).toBe(true);
    expect(isExpanded("/standard_shader_ball_scene/materials", "", {})).toBe(false);
  });

  it("updates visible prims when inventory changes and an open prim disappears", () => {
    expect(buildVisiblePrims(nestedInventory, "").map((prim) => prim.path)).toEqual([
      "/standard_shader_ball_scene",
      "/standard_shader_ball_scene/materials",
    ]);

    const after = buildVisiblePrims([nestedInventory[0]], "");
    expect(after.map((prim) => prim.path)).toEqual(["/standard_shader_ball_scene"]);
    expect(after[0].sets.map((entry) => entry.set.name)).toEqual(["example_material"]);
  });

  it("filters by prim path case-insensitively and shows all sets and options", () => {
    const byPath = buildVisiblePrims(filterInventory, "MATERIALS");
    expect(byPath.map((prim) => prim.path)).toEqual(["/standard_shader_ball_scene/materials"]);
    expect(byPath[0].sets.map((entry) => entry.set.name)).toEqual(["look"]);
    expect(byPath[0].sets[0].options.map((option) => option.label)).toEqual(["(none)", "red", "blue"]);

    const byParent = buildVisiblePrims(filterInventory, "standard");
    expect(byParent.map((prim) => prim.path)).toEqual([
      "/standard_shader_ball_scene",
      "/standard_shader_ball_scene/materials",
    ]);
    expect(byParent[0].sets.map((entry) => entry.set.name)).toEqual(["example_material", "scene_lights"]);
    expect(byParent[0].sets[1].options.map((option) => option.label)).toEqual(["(none)", "day", "night"]);
    expect(byParent[1].sets[0].options.map((option) => option.label)).toEqual(["(none)", "red", "blue"]);
  });

  it("filters by set name and shows all options for matching sets", () => {
    const visible = buildVisiblePrims(filterInventory, "SCENE_LIGHTS");
    expect(visible.map((prim) => prim.path)).toEqual(["/standard_shader_ball_scene"]);
    expect(visible[0].sets.map((entry) => entry.set.name)).toEqual(["scene_lights"]);
    expect(visible[0].sets[0].options.map((option) => option.label)).toEqual(["(none)", "day", "night"]);
  });

  it("filters by option name to only matching chips while keeping the selection marker", () => {
    const gold = buildVisiblePrims(filterInventory, "GoLd");
    expect(gold.map((prim) => prim.path)).toEqual(["/standard_shader_ball_scene"]);
    expect(gold[0].sets.map((entry) => entry.set.name)).toEqual(["example_material"]);
    expect(gold[0].sets[0].options.map((option) => option.label)).toEqual(["gold"]);
    expect(selectedIndex(gold[0].sets[0].options, gold[0].sets[0].set)).toBe(0);

    // The selected chip stays visible and checked even when it does not match.
    const bubblegum = buildVisiblePrims(filterInventory, "bub");
    expect(bubblegum[0].sets[0].options.map((option) => option.label)).toEqual(["gold", "bubblegum"]);
    expect(selectedIndex(bubblegum[0].sets[0].options, bubblegum[0].sets[0].set)).toBe(0);
  });

  it("auto-expands a section that was collapsed before filtering and restores defaults on clear", () => {
    let overrides = toggleSection("/standard_shader_ball_scene", "", {});
    expect(overrides["/standard_shader_ball_scene"]).toBe(false);
    expect(isExpanded("/standard_shader_ball_scene", "", overrides)).toBe(false);

    overrides = resetOverridesOnFilterChange(overrides, "", "example_material");
    expect(overrides).toEqual({});
    expect(isExpanded("/standard_shader_ball_scene", "example_material", overrides)).toBe(true);
    expect(isExpanded("/standard_shader_ball_scene/materials", "example_material", overrides)).toBe(true);

    overrides = resetOverridesOnFilterChange(overrides, "example_material", "");
    expect(isExpanded("/standard_shader_ball_scene", "", overrides)).toBe(true);
    expect(isExpanded("/standard_shader_ball_scene/materials", "", overrides)).toBe(false);
  });

  it("hides prims with no matches and restores defaults after clearing the filter", () => {
    expect(buildVisiblePrims(filterInventory, "nomatch_xyz")).toEqual([]);

    const look = buildVisiblePrims(filterInventory, "look");
    expect(look.map((prim) => prim.path)).toEqual(["/standard_shader_ball_scene/materials"]);
    expect(isExpanded("/standard_shader_ball_scene/materials", "look", {})).toBe(true);

    const cleared = buildVisiblePrims(filterInventory, "");
    expect(cleared.map((prim) => prim.path)).toEqual([
      "/standard_shader_ball_scene",
      "/standard_shader_ball_scene/materials",
      "/props/chair",
    ]);
    expect(isExpanded("/standard_shader_ball_scene", "", {})).toBe(true);
    expect(isExpanded("/standard_shader_ball_scene/materials", "", {})).toBe(false);
    expect(selectedIndex(cleared[1].sets[0].options, cleared[1].sets[0].set)).toBe(1);
  });

  it("falls back to the first option when the selection is not listed", () => {
    const set = { name: "shade", authored_selection: "missing", options: ["cream", "dark"] };
    const options = optionsOf(set);
    expect(options.map((option) => option.label)).toEqual(["(none)", "cream", "dark"]);
    expect(selectedIndex(options, set)).toBe(0);
  });

  it("moves focus and selects with arrow keys, Home and End", () => {
    const options = optionsOf({
      name: "look",
      authored_selection: "wood",
      options: ["wood", "metal", "fabric"],
    });

    expect(nextOptionIndex("ArrowDown", 1, options.length)).toBe(2);
    expect(nextOptionIndex("ArrowRight", 2, options.length)).toBe(3);
    expect(nextOptionIndex("ArrowDown", 3, options.length)).toBe(0);
    expect(nextOptionIndex("ArrowUp", 0, options.length)).toBe(3);
    expect(nextOptionIndex("Home", 1, options.length)).toBe(0);
    expect(nextOptionIndex("End", 0, options.length)).toBe(3);
    expect(nextOptionIndex("ArrowLeft", 3, options.length)).toBe(2);
  });

  it("navigates the filtered option subset", () => {
    const inventory: PrimVariantSets[] = [
      {
        path: "/Chair",
        sets: [{ name: "look", authored_selection: "wood", options: ["wood", "metal", "wood-grain"] }],
      },
    ];
    const visible = buildVisiblePrims(inventory, "wood");
    const set = visible[0].sets[0];
    expect(set.options.map((option) => option.label)).toEqual(["wood", "wood-grain"]);
    expect(selectedIndex(set.options, set.set)).toBe(0);
    expect(nextOptionIndex("ArrowDown", 0, set.options.length)).toBe(1);
    expect(set.options[1].value).toBe("wood-grain");
  });
});

describe("variantState", () => {
  it("ignores navigation while the set is pending and disabled, and dedupes pending selections", async () => {
    expect(nextOptionIndex("ArrowDown", 0, 3, () => true)).toBeNull();

    const pending = deferred<string | null>();
    const setVariantSelectionAt = vi.fn(() => pending.promise);
    const state = createVariantState({
      setVariantSelectionAt,
      resetVariantPrim: vi.fn(async () => null),
      resetAllVariants: vi.fn(async () => null),
    });

    const first = state.choose("/Chair", look(), "metal");
    expect(state.pending[keyOf("/Chair", "look")]).toBe(true);
    const second = state.choose("/Chair", look(), "fabric");
    expect(setVariantSelectionAt).toHaveBeenCalledTimes(1);

    pending.resolve(null);
    await Promise.all([first, second]);
    expect(state.pending[keyOf("/Chair", "look")]).toBe(false);
  });

  it("shows the backend error for a choose and clears it after a successful selection", async () => {
    const setVariantSelectionAt = vi
      .fn()
      .mockResolvedValueOnce("invalid variant selection")
      .mockResolvedValueOnce(null);
    const state = createVariantState({
      setVariantSelectionAt,
      resetVariantPrim: vi.fn(async () => null),
      resetAllVariants: vi.fn(async () => null),
    });

    await state.choose("/Chair", look(), "metal");
    expect(state.errors[keyOf("/Chair", "look")]).toBe("invalid variant selection");
    expect(state.errors[keyOf("/Table", "material")]).toBeUndefined();

    await state.choose("/Chair", look(), "fabric");
    expect(state.errors[keyOf("/Chair", "look")]).toBeNull();
    expect(setVariantSelectionAt).toHaveBeenLastCalledWith("/Chair", "look", "fabric");
  });

  it("keeps the set pending until the choose resolves", async () => {
    const pending = deferred<string | null>();
    const setVariantSelectionAt = vi.fn(() => pending.promise);
    const state = createVariantState({
      setVariantSelectionAt,
      resetVariantPrim: vi.fn(async () => null),
      resetAllVariants: vi.fn(async () => null),
    });

    const call = state.choose("/Chair", look(), "metal");
    expect(state.pending[keyOf("/Chair", "look")]).toBe(true);
    expect(state.pending[keyOf("/Table", "material")]).toBeUndefined();

    const duplicate = state.choose("/Chair", look(), "metal");
    expect(setVariantSelectionAt).toHaveBeenCalledTimes(1);

    pending.resolve(null);
    await Promise.all([call, duplicate]);
    expect(state.pending[keyOf("/Chair", "look")]).toBe(false);
  });

  it("resets a nested prim through the port without toggling or error when unchanged", async () => {
    const resetVariantPrim = vi.fn(async () => null);
    const state = createVariantState({
      setVariantSelectionAt: vi.fn(async () => null),
      resetVariantPrim,
      resetAllVariants: vi.fn(async () => null),
    });

    await state.resetPrim("/standard_shader_ball_scene/materials");
    expect(resetVariantPrim).toHaveBeenCalledWith("/standard_shader_ball_scene/materials");
    expect(state.resetError).toBeNull();
    expect(state.resetting).toBe(false);
  });

  it("resets all variants and handles pending and errors", async () => {
    const pending = deferred<string | null>();
    const resetAllVariants = vi.fn(() => pending.promise);
    const state = createVariantState({
      setVariantSelectionAt: vi.fn(async () => null),
      resetVariantPrim: vi.fn(async () => null),
      resetAllVariants,
    });

    const first = state.resetAll();
    expect(state.resetting).toBe(true);
    const second = state.resetAll();
    expect(resetAllVariants).toHaveBeenCalledTimes(1);

    pending.resolve("reset failed on /Chair");
    await Promise.all([first, second]);
    expect(state.resetting).toBe(false);
    expect(state.resetError).toBe("reset failed on /Chair");
  });

  it("prevents duplicate per-prim resets while pending and shows the backend error", async () => {
    const pending = deferred<string | null>();
    const resetVariantPrim = vi.fn(() => pending.promise);
    const state = createVariantState({
      setVariantSelectionAt: vi.fn(async () => null),
      resetVariantPrim,
      resetAllVariants: vi.fn(async () => null),
    });

    const first = state.resetPrim("/Chair");
    expect(state.resetting).toBe(true);
    const second = state.resetPrim("/Chair");
    expect(resetVariantPrim).toHaveBeenCalledTimes(1);
    expect(resetVariantPrim).toHaveBeenCalledWith("/Chair");

    pending.resolve("prim not found: /Chair");
    await Promise.all([first, second]);
    expect(state.resetting).toBe(false);
    expect(state.resetError).toBe("prim not found: /Chair");
  });
});
