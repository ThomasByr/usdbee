// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_KEYBINDINGS,
  controlsState,
  loadControlPreferences,
  resetControls,
  resetKeybindings,
  saveControlPreferences,
  saveKeybindings,
} from "./controlsState.svelte";

beforeEach(() => {
  resetControls();
  resetKeybindings();
  localStorage.clear();
});

describe("controlsState keybinding defaults", () => {
  it("gizmo mode shortcuts exist and never collide with other bindings", () => {
    const kb = controlsState.keybindings;
    expect(kb.gizmoTranslate).toBe("1");
    expect(kb.gizmoRotate).toBe("2");
    expect(kb.gizmoScale).toBe("3");
    // A collision would make one key silently shadow another action.
    const values = Object.values(kb);
    expect(new Set(values).size).toBe(values.length);
  });

  it("exports a default snapshot including the palette combo", () => {
    expect(DEFAULT_KEYBINDINGS.commandPalette).toBe("mod+p");
  });

  it("binds camera cycling to c by default", () => {
    expect(DEFAULT_KEYBINDINGS.cycleCamera).toBe("c");
  });

  it("binds play/pause to k by default", () => {
    expect(controlsState.keybindings.playPause).toBe("k");
  });

  it("binds frame stepping to the arrow keys by default", () => {
    expect(DEFAULT_KEYBINDINGS.nextFrame).toBe("arrowright");
    expect(DEFAULT_KEYBINDINGS.previousFrame).toBe("arrowleft");
  });

  it("binds tab navigation to the mod chords by default", () => {
    expect(DEFAULT_KEYBINDINGS.nextTab).toBe("mod+tab");
    expect(DEFAULT_KEYBINDINGS.previousTab).toBe("mod+shift+tab");
    expect(DEFAULT_KEYBINDINGS.closeTab).toBe("mod+w");
    expect(DEFAULT_KEYBINDINGS.swapTabNext).toBe("mod+pagedown");
    expect(DEFAULT_KEYBINDINGS.swapTabPrevious).toBe("mod+pageup");
  });

  it("drops a stored binding whose action no longer exists", () => {
    localStorage.setItem(
      "usdbee_keybindings",
      JSON.stringify({ nextTab: "mod+shift+tab", switchTabRight: "mod+pagedown" }),
    );

    loadControlPreferences();

    expect(controlsState.keybindings.nextTab).toBe("mod+shift+tab");
    expect("switchTabRight" in controlsState.keybindings).toBe(false);
  });

  it("reset restores the defaults without letting the state leak into them", () => {
    controlsState.keybindings.forward = "x";
    expect(DEFAULT_KEYBINDINGS.forward).toBe("z");

    resetKeybindings();

    expect(controlsState.keybindings.forward).toBe("z");
    expect({ ...controlsState.keybindings }).toEqual({ ...DEFAULT_KEYBINDINGS });
  });

  it("persists the reset keybindings", () => {
    controlsState.keybindings.forward = "x";
    saveKeybindings();
    resetKeybindings();

    expect(JSON.parse(localStorage.getItem("usdbee_keybindings")!)).toEqual({ ...DEFAULT_KEYBINDINGS });
  });
});

describe("controls reset", () => {
  it("restores the mouse and speed defaults and persists them", () => {
    controlsState.moveSpeedFactor = 4;
    controlsState.mouseButtonLeft = "zoom";

    resetControls();

    expect(controlsState.moveSpeedFactor).toBe(1);
    expect(controlsState.mouseButtonLeft).toBe("rotate");
    expect(JSON.parse(localStorage.getItem("usdbee_controls")!).moveSpeedFactor).toBe(1);
  });
});

describe("paletteTabExecutes preference", () => {
  it("defaults to true", () => {
    expect(controlsState.paletteTabExecutes).toBe(true);
  });

  it("round-trips through usdbee_controls", () => {
    controlsState.paletteTabExecutes = false;
    saveControlPreferences();

    controlsState.paletteTabExecutes = true;
    loadControlPreferences();

    expect(controlsState.paletteTabExecutes).toBe(false);
  });

  it("stays true when the stored blob predates the field", () => {
    localStorage.setItem("usdbee_controls", JSON.stringify({ invertMouseX: true }));

    loadControlPreferences();

    expect(controlsState.paletteTabExecutes).toBe(true);
    expect(controlsState.invertMouseX).toBe(true);
  });
});

describe("storage failures", () => {
  it("keeps the current controls when storage reads throw", () => {
    controlsState.moveSpeedFactor = 2;
    const spy = vi.spyOn(localStorage, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    try {
      expect(() => loadControlPreferences()).not.toThrow();
      expect(controlsState.moveSpeedFactor).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  it("does not throw when saving controls or keybindings fails", () => {
    const spy = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    try {
      expect(() => saveControlPreferences()).not.toThrow();
      expect(() => saveKeybindings()).not.toThrow();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("gizmo space toggle keybinding", () => {
  it("binds gizmoToggleSpace to x without collisions", () => {
    expect(DEFAULT_KEYBINDINGS.gizmoToggleSpace).toBe("x");
    const others = Object.entries(DEFAULT_KEYBINDINGS)
      .filter(([action]) => action !== "gizmoToggleSpace")
      .map(([, key]) => key);
    expect(others).not.toContain("x");
  });

  it("applies the new default to an older saved keybinding blob", () => {
    localStorage.setItem("usdbee_keybindings", JSON.stringify({ gizmoTranslate: "7" }));

    loadControlPreferences();

    expect(controlsState.keybindings.gizmoTranslate).toBe("7");
    expect(controlsState.keybindings.gizmoToggleSpace).toBe("x");
  });
});

describe("selectionModifier preference", () => {
  it("defaults to mod", () => {
    expect(controlsState.selectionModifier).toBe("mod");
  });

  it("round-trips through usdbee_controls", () => {
    controlsState.selectionModifier = "alt";
    saveControlPreferences();

    controlsState.selectionModifier = "mod";
    loadControlPreferences();

    expect(controlsState.selectionModifier).toBe("alt");
  });

  it("rejects an unknown stored selection modifier", () => {
    localStorage.setItem("usdbee_controls", JSON.stringify({ selectionModifier: "shift" }));

    loadControlPreferences();

    expect(controlsState.selectionModifier).toBe("mod");
  });

  it("reset restores mod", () => {
    controlsState.selectionModifier = "alt";

    resetControls();

    expect(controlsState.selectionModifier).toBe("mod");
  });
});

describe("selectStage keybinding", () => {
  it("binds selectStage to mod+a by default and matches Ctrl/Cmd+a only", async () => {
    const { matchesBinding } = await import("../utils/keys.js");
    expect(DEFAULT_KEYBINDINGS.selectStage).toBe("mod+a");
    expect(
      matchesBinding(
        new KeyboardEvent("keydown", { key: "a", ctrlKey: true }),
        controlsState.keybindings.selectStage,
      ),
    ).toBe(true);
    expect(
      matchesBinding(
        new KeyboardEvent("keydown", { key: "a", metaKey: true }),
        controlsState.keybindings.selectStage,
      ),
    ).toBe(true);
    expect(
      matchesBinding(new KeyboardEvent("keydown", { key: "a" }), controlsState.keybindings.selectStage),
    ).toBe(false);
  });
});

describe("focusGizmo keybinding", () => {
  it("binds focusGizmo to mod+f by default without collisions and matches Ctrl/Cmd+f", async () => {
    const { matchesBinding } = await import("../utils/keys.js");
    expect(DEFAULT_KEYBINDINGS.focusGizmo).toBe("mod+f");
    const values = Object.values(DEFAULT_KEYBINDINGS);
    expect(new Set(values).size).toBe(values.length);
    expect(
      matchesBinding(
        new KeyboardEvent("keydown", { key: "f", ctrlKey: true }),
        controlsState.keybindings.focusGizmo,
      ),
    ).toBe(true);
    expect(
      matchesBinding(
        new KeyboardEvent("keydown", { key: "f", metaKey: true }),
        controlsState.keybindings.focusGizmo,
      ),
    ).toBe(true);
    expect(
      matchesBinding(new KeyboardEvent("keydown", { key: "f" }), controlsState.keybindings.focusGizmo),
    ).toBe(false);
    expect(
      matchesBinding(
        new KeyboardEvent("keydown", { key: "f", ctrlKey: true, shiftKey: true }),
        controlsState.keybindings.focusGizmo,
      ),
    ).toBe(false);
  });

  it("applies default focusGizmo binding to an older saved keybinding blob that omits it", () => {
    localStorage.setItem("usdbee_keybindings", JSON.stringify({ gizmoToggleSpace: "v" }));
    loadControlPreferences();
    expect(controlsState.keybindings.focusGizmo).toBe("mod+f");
    expect(controlsState.keybindings.gizmoToggleSpace).toBe("v");
  });

  it("loads custom stored focusGizmo binding and persists it on save", async () => {
    const { matchesBinding } = await import("../utils/keys.js");
    localStorage.setItem("usdbee_keybindings", JSON.stringify({ focusGizmo: "f" }));
    loadControlPreferences();
    expect(controlsState.keybindings.focusGizmo).toBe("f");
    expect(
      matchesBinding(new KeyboardEvent("keydown", { key: "f" }), controlsState.keybindings.focusGizmo),
    ).toBe(true);
    saveKeybindings();
    expect(JSON.parse(localStorage.getItem("usdbee_keybindings")!).focusGizmo).toBe("f");
  });

  it("resetKeybindings restores default focusGizmo binding in place on shared keybindings object", () => {
    const ref = controlsState.keybindings;
    controlsState.keybindings.focusGizmo = "f";
    resetKeybindings();
    expect(controlsState.keybindings).toBe(ref);
    expect(controlsState.keybindings.focusGizmo).toBe("mod+f");
  });
});
