import type { SelectionModifier } from "#lib/render/viewportPicking.js";

export const DEFAULT_KEYBINDINGS = {
  playPause: "k",
  nextFrame: "arrowright",
  previousFrame: "arrowleft",
  forward: "z",
  backward: "s",
  left: "q",
  right: "d",
  turnLeft: "a",
  turnRight: "e",
  up: " ",
  down: "shift",
  gizmoTranslate: "1",
  gizmoRotate: "2",
  gizmoScale: "3",
  gizmoToggleSpace: "x",
  focusGizmo: "mod+f",
  selectStage: "mod+a",
  cycleCamera: "c",
  commandPalette: "mod+p",
  nextTab: "mod+tab",
  previousTab: "mod+shift+tab",
  closeTab: "mod+w",
  swapTabNext: "mod+pagedown",
  swapTabPrevious: "mod+pageup",
};

const CONTROL_DEFAULTS = {
  moveSpeedFactor: 1.0,
  rotSpeedFactor: 1.0,
  invertMouseX: false,
  invertMouseY: false,
  mouseButtonLeft: "rotate",
  mouseButtonMiddle: "zoom",
  mouseButtonRight: "pan",
  selectionModifier: "mod" as SelectionModifier,
  paletteTabExecutes: true,
};

export const controlsState = $state({
  ...CONTROL_DEFAULTS,
  keybindings: { ...DEFAULT_KEYBINDINGS },
});

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function saveControlPreferences() {
  try {
    localStorage.setItem(
      "usdbee_controls",
      JSON.stringify({
        moveSpeedFactor: controlsState.moveSpeedFactor,
        rotSpeedFactor: controlsState.rotSpeedFactor,
        invertMouseX: controlsState.invertMouseX,
        invertMouseY: controlsState.invertMouseY,
        mouseButtonLeft: controlsState.mouseButtonLeft,
        mouseButtonMiddle: controlsState.mouseButtonMiddle,
        mouseButtonRight: controlsState.mouseButtonRight,
        selectionModifier: controlsState.selectionModifier,
        paletteTabExecutes: controlsState.paletteTabExecutes,
      }),
    );
  } catch {
    // Storage can be unavailable or full; keep the in-memory controls.
  }
}

export function saveKeybindings() {
  try {
    localStorage.setItem("usdbee_keybindings", JSON.stringify(controlsState.keybindings));
  } catch {
    // Storage can be unavailable or full; keep the in-memory keybindings.
  }
}

export function resetKeybindings() {
  // In place so a bound `keybindings` prop sees the reset without a reassign.
  Object.assign(controlsState.keybindings, DEFAULT_KEYBINDINGS);
  saveKeybindings();
}

export function resetControls() {
  Object.assign(controlsState, CONTROL_DEFAULTS);
  saveControlPreferences();
}

export function loadControlPreferences() {
  const savedControls = readStorage("usdbee_controls");
  if (savedControls) {
    try {
      const parsed = JSON.parse(savedControls);
      if (parsed.moveSpeedFactor !== undefined) controlsState.moveSpeedFactor = parsed.moveSpeedFactor;
      if (parsed.rotSpeedFactor !== undefined) controlsState.rotSpeedFactor = parsed.rotSpeedFactor;
      if (parsed.invertMouseX !== undefined) controlsState.invertMouseX = parsed.invertMouseX;
      if (parsed.invertMouseY !== undefined) controlsState.invertMouseY = parsed.invertMouseY;
      if (parsed.mouseButtonLeft !== undefined) controlsState.mouseButtonLeft = parsed.mouseButtonLeft;
      if (parsed.mouseButtonMiddle !== undefined) controlsState.mouseButtonMiddle = parsed.mouseButtonMiddle;
      if (parsed.mouseButtonRight !== undefined) controlsState.mouseButtonRight = parsed.mouseButtonRight;
      if (parsed.selectionModifier === "mod" || parsed.selectionModifier === "alt")
        controlsState.selectionModifier = parsed.selectionModifier;
      if (parsed.paletteTabExecutes !== undefined)
        controlsState.paletteTabExecutes = parsed.paletteTabExecutes;
    } catch (e) {
      console.warn("Failed to load control preferences", e);
    }
  }

  const savedKeys = readStorage("usdbee_keybindings");
  if (savedKeys) {
    try {
      const parsed = JSON.parse(savedKeys);
      // Known actions only: a renamed binding left in an old blob must not
      // become a row of its own.
      const known = controlsState.keybindings as Record<string, string>;
      for (const action of Object.keys(known)) {
        if (typeof parsed[action] === "string") known[action] = parsed[action];
      }
    } catch (e) {
      console.warn("Failed to load keybindings", e);
    }
  }
}
