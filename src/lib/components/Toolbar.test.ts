// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount, tick } from "svelte";
import { SvelteMap } from "svelte/reactivity";

const editMocks = vi.hoisted(() => ({
  undo: vi.fn(async () => {}),
  redo: vi.fn(async () => {}),
}));

vi.mock("#lib/state/editState.svelte.js", () => ({
  editState: {
    canUndo: false,
    canRedo: false,
    undo: editMocks.undo,
    redo: editMocks.redo,
  },
}));

const stageMocks = vi.hoisted(() => ({
  inventoryMap: null as {
    set(key: string, value: import("#lib/stage/types.js").PrimVariantSets[]): void;
  } | null,
  hasOverrides: false,
  setVariantSelectionAt: vi.fn(async () => null as string | null),
}));

vi.mock("#lib/stage/stageState.svelte.js", async () => {
  const { SvelteMap } = await import("svelte/reactivity");
  const inventoryMap = new SvelteMap<string, import("#lib/stage/types.js").PrimVariantSets[]>();
  inventoryMap.set("items", []);
  stageMocks.inventoryMap = inventoryMap;
  return {
    stageState: {
      get variantInventory() {
        return inventoryMap.get("items") ?? [];
      },
      hasVariantOverrides: () => stageMocks.hasOverrides,
      isVariantPrimOverridden: () => false,
      resetVariantPrim: vi.fn(async () => null as string | null),
      resetAllVariants: vi.fn(async () => null as string | null),
      setVariantSelectionAt: stageMocks.setVariantSelectionAt,
    },
  };
});

function setInventory(items: import("#lib/stage/types.js").PrimVariantSets[]) {
  stageMocks.inventoryMap!.set("items", items);
}

import Toolbar from "./Toolbar.svelte";
import type { RendererKit } from "#lib/three/RendererKit.svelte.js";
import { tabsState } from "#lib/state/tabsState.svelte.js";
import { editState } from "#lib/state/editState.svelte.js";
import { variantModalState } from "#lib/state/variantModalState.svelte.js";

const viewer = {
  fov: 75,
  enableDamping: true,
  triangleCount: 0,
} as unknown as RendererKit;

let instance: ReturnType<typeof mount> | null = null;

type ToolbarProps = {
  viewer: RendererKit;
  gizmoMode: "translate" | "rotate" | "scale";
  gizmoMessage: string | null;
  attachable: boolean;
  disabled?: boolean;
};

function render(props: Partial<ToolbarProps> = {}, disabledMap?: SvelteMap<string, boolean>) {
  const base = {
    viewer,
    gizmoMode: "translate" as const,
    gizmoMessage: null,
    attachable: true,
    ...props,
  };
  instance = mount(Toolbar, {
    target: document.body,
    props: disabledMap
      ? {
          ...base,
          get disabled() {
            return disabledMap.get("value") ?? false;
          },
        }
      : base,
  });
}

function radio(label: string): HTMLButtonElement {
  return document.querySelector<HTMLButtonElement>(`[role="radio"][aria-label="${label}"]`)!;
}

beforeEach(() => {
  instance = null;
  localStorage.clear();
  editMocks.undo.mockClear();
  editMocks.redo.mockClear();
  editState.canUndo = false;
  editState.canRedo = false;
  setInventory([]);
  variantModalState.open = false;
  stageMocks.hasOverrides = false;
  stageMocks.setVariantSelectionAt.mockClear();
  Object.assign(viewer, {
    fov: 75,
    enableDamping: true,
    triangleCount: 0,
    camera: { fov: 75, updateProjectionMatrix: vi.fn() },
    controls: { enableDamping: true },
    resetCameraView: vi.fn(),
  });
});

afterEach(() => {
  if (instance !== null) unmount(instance);
  instance = null;
  variantModalState.open = false;
  document.body.innerHTML = "";
});

describe("Toolbar disabled chrome", () => {
  it("renders inert and subdued when disabled", async () => {
    render({ attachable: false, disabled: true });
    await tick();

    const bar = document.querySelector<HTMLDivElement>(".top-toolbar");
    expect(bar).not.toBeNull();
    expect(bar!.hasAttribute("inert")).toBe(true);
    expect(bar!.classList.contains("disabled")).toBe(true);
  });

  it("renders interactive by default", async () => {
    render({ attachable: false });
    await tick();

    const bar = document.querySelector<HTMLDivElement>(".top-toolbar")!;
    expect(bar.hasAttribute("inert")).toBe(false);
    expect(bar.classList.contains("disabled")).toBe(false);
  });
});

describe("Toolbar undo and redo", () => {
  it("renders icon-only buttons with accessible names and preserved titles", async () => {
    render();
    await tick();

    const undo = document.querySelector<HTMLButtonElement>('button[aria-label="Undo"]')!;
    expect(undo).not.toBeNull();
    expect(undo.title).toBe("Undo (Ctrl+Z)");
    expect(undo.textContent?.trim()).toBe("");
    expect(undo.querySelector("svg")).not.toBeNull();
    expect(undo.disabled).toBe(true);
    expect(undo.classList.contains("icon-btn")).toBe(false);
    expect(undo.classList.contains("bar-icon-btn")).toBe(true);

    const redo = document.querySelector<HTMLButtonElement>('button[aria-label="Redo"]')!;
    expect(redo).not.toBeNull();
    expect(redo.title).toBe("Redo (Ctrl+Y or Ctrl+Shift+Z)");
    expect(redo.textContent?.trim()).toBe("");
    expect(redo.querySelector("svg")).not.toBeNull();
    expect(redo.disabled).toBe(true);
  });

  it("runs undo and redo when available", async () => {
    editState.canUndo = true;
    editState.canRedo = true;
    render();
    await tick();

    const undo = document.querySelector<HTMLButtonElement>('button[aria-label="Undo"]')!;
    const redo = document.querySelector<HTMLButtonElement>('button[aria-label="Redo"]')!;
    expect(undo.disabled).toBe(false);
    expect(redo.disabled).toBe(false);

    undo.click();
    redo.click();
    expect(editMocks.undo).toHaveBeenCalledTimes(1);
    expect(editMocks.redo).toHaveBeenCalledTimes(1);
  });
});

describe("Toolbar camera tile", () => {
  it("keeps Reset View, FOV and Inertia with titles and accessible names", async () => {
    render();
    await tick();

    const tile = document.querySelector<HTMLDivElement>(".camera-tile");
    expect(tile).not.toBeNull();

    const reset = tile!.querySelector<HTMLButtonElement>('button[title="Reset View"]')!;
    expect(reset).not.toBeNull();
    expect(reset.getAttribute("aria-label")).toBe("Reset View");
    expect(reset.textContent?.trim()).toBe("");
    expect(reset.querySelector("svg")).not.toBeNull();

    const fov = tile!.querySelector<HTMLButtonElement>('button[title="Field of View"]')!;
    expect(fov).not.toBeNull();
    expect(fov.getAttribute("aria-label")).toBe("Field of View");
    expect(fov.textContent?.trim()).toBe("");
    expect(fov.querySelector("svg")).not.toBeNull();

    const inertia = tile!.querySelector<HTMLButtonElement>('button[title="Toggle Camera Inertia"]')!;
    expect(inertia).not.toBeNull();
    expect(inertia.getAttribute("aria-label")).toBe("Toggle Camera Inertia");
    expect(inertia.textContent?.trim()).toBe("");
    expect(inertia.querySelector("svg")).not.toBeNull();
  });

  it("forgets the tab's saved camera when Reset View is clicked", async () => {
    const forget = vi.spyOn(tabsState, "forgetActiveCamera");
    const resetView = vi.fn();
    Object.assign(viewer, { resetCameraView: resetView });
    render({ attachable: false });
    await tick();

    document.querySelector<HTMLButtonElement>('button[title="Reset View"]')!.click();

    expect(forget).toHaveBeenCalledTimes(1);
    expect(resetView).toHaveBeenCalledTimes(1);
    forget.mockRestore();
  });

  it("toggles the FOV slider dropdown and applies slider changes", async () => {
    const updateProjectionMatrix = vi.fn();
    Object.assign(viewer, { fov: 75, camera: { fov: 75, updateProjectionMatrix } });
    render();
    await tick();

    const fovButton = document.querySelector<HTMLButtonElement>('button[title="Field of View"]')!;
    expect(document.querySelector(".slider-dropdown")).toBeNull();

    fovButton.click();
    await tick();

    const dropdown = document.querySelector<HTMLDivElement>(".slider-dropdown");
    expect(dropdown).not.toBeNull();
    const slider = dropdown!.querySelector<HTMLInputElement>('input[type="range"]')!;
    expect(slider.getAttribute("aria-label")).toBe("Field of View");
    expect(slider.min).toBe("10");
    expect(slider.max).toBe("120");
    expect(slider.value).toBe("75");
    expect(dropdown!.querySelector(".fov-value")!.textContent).toBe("75°");

    slider.value = "90";
    slider.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
    expect(viewer.fov).toBe(90);
    expect(viewer.camera!.fov).toBe(90);
    expect(updateProjectionMatrix).toHaveBeenCalled();

    slider.dispatchEvent(new Event("change", { bubbles: true }));
    expect(localStorage.getItem("cameraFov")).toBe("90");

    const reset = dropdown!.querySelector<HTMLButtonElement>(".slider-reset")!;
    expect(reset).not.toBeNull();
    reset.click();
    await tick();
    expect(viewer.fov).toBe(75);
    expect(viewer.camera!.fov).toBe(75);
    expect(localStorage.getItem("cameraFov")).toBe("75");

    fovButton.click();
    await tick();
    expect(document.querySelector(".slider-dropdown")).toBeNull();
  });

  it("shows Inertia as on when damping is enabled and toggles it off", async () => {
    render();
    await tick();

    const inertia = document.querySelector<HTMLButtonElement>('button[title="Toggle Camera Inertia"]')!;
    expect(inertia.classList.contains("on")).toBe(true);
    expect(inertia.getAttribute("aria-pressed")).toBe("true");

    inertia.click();
    await tick();

    expect(viewer.enableDamping).toBe(false);
    expect(viewer.controls!.enableDamping).toBe(false);
    expect(localStorage.getItem("cameraDamping")).toBe("false");

    inertia.click();
    await tick();

    expect(viewer.enableDamping).toBe(true);
    expect(viewer.controls!.enableDamping).toBe(true);
    expect(localStorage.getItem("cameraDamping")).toBe("true");
  });

  it("shows Inertia as off when damping is disabled", async () => {
    Object.assign(viewer, { enableDamping: false, controls: { enableDamping: false } });
    render();
    await tick();

    const inertia = document.querySelector<HTMLButtonElement>('button[title="Toggle Camera Inertia"]')!;
    expect(inertia.classList.contains("on")).toBe(false);
    expect(inertia.getAttribute("aria-pressed")).toBe("false");
  });
});

describe("Toolbar gizmo tile", () => {
  it("renders a radiogroup with icon-only Move, Rotate and Scale segments", async () => {
    render({ gizmoMode: "rotate" });
    await tick();

    const group = document.querySelector<HTMLDivElement>('[role="radiogroup"]');
    expect(group).not.toBeNull();
    const radios = [...group!.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(radios).toHaveLength(3);

    const titles: Record<string, string> = {
      Move: "Move the selected prim (viewport gizmo)",
      Rotate: "Rotate the selected prim (XYZ Euler degrees)",
      Scale: "Scale the selected prim",
    };
    for (const [label, title] of Object.entries(titles)) {
      const button = radio(label);
      expect(button).not.toBeNull();
      expect(button.title).toBe(title);
      expect(button.textContent?.trim()).toBe("");
      expect(button.querySelector("svg")).not.toBeNull();
      expect(button.disabled).toBe(false);
    }

    expect(radio("Move").getAttribute("aria-checked")).toBe("false");
    expect(radio("Rotate").getAttribute("aria-checked")).toBe("true");
    expect(radio("Scale").getAttribute("aria-checked")).toBe("false");
    expect(radio("Rotate").classList.contains("active")).toBe(true);
    expect(radio("Move").classList.contains("active")).toBe(false);

    const thumb = document.querySelector<HTMLElement>(".gizmo-thumb")!;
    expect(thumb).not.toBeNull();
    expect(thumb.style.transform).toContain("100%");
  });

  it("changes mode and slides the thumb when a segment is clicked", async () => {
    render({ gizmoMode: "translate" });
    await tick();

    const thumb = document.querySelector<HTMLElement>(".gizmo-thumb")!;
    expect(radio("Move").getAttribute("aria-checked")).toBe("true");
    expect(thumb.style.transform).toContain("0%");

    radio("Rotate").click();
    await tick();
    expect(radio("Rotate").getAttribute("aria-checked")).toBe("true");
    expect(radio("Rotate").classList.contains("active")).toBe(true);
    expect(radio("Move").getAttribute("aria-checked")).toBe("false");
    expect(radio("Move").classList.contains("active")).toBe(false);
    expect(thumb.style.transform).toContain("100%");

    radio("Scale").click();
    await tick();
    expect(radio("Scale").getAttribute("aria-checked")).toBe("true");
    expect(thumb.style.transform).toContain("200%");
  });

  it("moves selection and focus with arrow keys", async () => {
    render({ gizmoMode: "translate" });
    await tick();

    const move = radio("Move");
    const rotate = radio("Rotate");
    const scale = radio("Scale");

    move.focus();
    move.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await tick();
    expect(rotate.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(rotate);

    rotate.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await tick();
    expect(scale.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(scale);

    scale.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await tick();
    expect(move.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(move);

    move.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    await tick();
    expect(scale.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(scale);

    scale.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    await tick();
    expect(rotate.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(rotate);
  });

  it("moves selection and focus with Home and End keys", async () => {
    render({ gizmoMode: "translate" });
    await tick();

    const move = radio("Move");
    const scale = radio("Scale");

    move.focus();
    move.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    await tick();
    expect(scale.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(scale);

    scale.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    await tick();
    expect(move.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(move);
  });

  it("selects the focused segment with Enter and Space", async () => {
    render({ gizmoMode: "translate" });
    await tick();

    const scale = radio("Scale");
    scale.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await tick();
    expect(scale.getAttribute("aria-checked")).toBe("true");

    const move = radio("Move");
    move.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    await tick();
    expect(move.getAttribute("aria-checked")).toBe("true");
  });

  it("disables the gizmo segments and ignores input when not attachable", async () => {
    render({ attachable: false, gizmoMode: "translate" });
    await tick();

    const group = document.querySelector<HTMLDivElement>('[role="radiogroup"]')!;
    expect(group.getAttribute("aria-disabled")).toBe("true");
    for (const label of ["Move", "Rotate", "Scale"]) {
      expect(radio(label).disabled).toBe(true);
    }

    radio("Rotate").click();
    await tick();
    expect(radio("Move").getAttribute("aria-checked")).toBe("true");

    radio("Move").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await tick();
    expect(radio("Move").getAttribute("aria-checked")).toBe("true");
  });

  it("keeps the gizmo status warning rendering", async () => {
    render({ gizmoMessage: "No editable prim selected" });
    await tick();

    const status = document.querySelector<HTMLSpanElement>(".gizmo-status")!;
    expect(status).not.toBeNull();
    expect(status.textContent).toContain("⚠");
    expect(status.title).toBe("No editable prim selected");
  });
});

describe("Toolbar triangle count", () => {
  it("renders compact text with the exact count as its title", async () => {
    Object.assign(viewer, { triangleCount: 1_234 });
    render();
    await tick();

    const count = document.querySelector<HTMLDivElement>(".triangle-count")!;
    expect(count).not.toBeNull();
    expect(count.textContent?.trim()).toBe("1.2K");
    expect(count.title).toBe((1_234).toLocaleString());
    expect(count.querySelector("svg")).not.toBeNull();
  });

  it("shows exact text under 1000", async () => {
    Object.assign(viewer, { triangleCount: 999 });
    render();
    await tick();

    const count = document.querySelector<HTMLDivElement>(".triangle-count")!;
    expect(count.textContent?.trim()).toBe("999");
    expect(count.title).toBe("999");
  });

  it("renders millions compactly with the exact title", async () => {
    Object.assign(viewer, { triangleCount: 1_200_000 });
    render();
    await tick();

    const count = document.querySelector<HTMLDivElement>(".triangle-count")!;
    expect(count.textContent?.trim()).toBe("1.2M");
    expect(count.title).toBe((1_200_000).toLocaleString());
  });
});

describe("Toolbar variant button", () => {
  const inventory = [
    {
      path: "/World/Chair",
      sets: [{ name: "look", authored_selection: "wood", options: ["wood", "metal"] }],
    },
  ];

  it("is absent when the stage has no variant sets", async () => {
    render();
    await tick();

    expect(document.querySelector('button[aria-label="Variants"]')).toBeNull();
  });

  it("renders an icon and label without a state mark at baseline", async () => {
    setInventory(structuredClone(inventory));
    render();
    await tick();

    const button = document.querySelector<HTMLButtonElement>('button[aria-label="Variants"]');
    expect(button).not.toBeNull();
    expect(button!.title).toBe("Variants");
    expect(button!.getAttribute("aria-label")).toBe("Variants");
    expect(button!.textContent?.trim()).toBe("Variants");
    expect(button!.querySelector("svg")).not.toBeNull();
    expect(button!.getAttribute("aria-haspopup")).toBe("dialog");
    expect(button!.getAttribute("aria-expanded")).toBe("false");
    expect(button!.querySelector(".variant-dot")).toBeNull();
  });

  it("shows a state mark when variant overrides exist", async () => {
    setInventory(structuredClone(inventory));
    stageMocks.hasOverrides = true;
    render();
    await tick();

    const button = document.querySelector<HTMLButtonElement>('button[aria-label="Variants"]');
    expect(button!.querySelector(".variant-dot")).not.toBeNull();
  });

  it("opens the variant modal with the inventory and closes it again", async () => {
    setInventory(structuredClone(inventory));
    render();
    await tick();

    const button = document.querySelector<HTMLButtonElement>('button[aria-label="Variants"]')!;
    button.click();
    await tick();

    expect(button.getAttribute("aria-expanded")).toBe("true");
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain("Variants");
    expect(dialog!.textContent).toContain("/World/Chair");
    expect(dialog!.textContent).toContain("look");

    document.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
    await tick();

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(button.getAttribute("aria-expanded")).toBe("false");
  });

  it("closes the variant modal when the stage inventory empties", async () => {
    setInventory(structuredClone(inventory));
    render();
    await tick();

    document.querySelector<HTMLButtonElement>('button[aria-label="Variants"]')!.click();
    await tick();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    setInventory([]);
    flushSync();
    await tick();

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.querySelector('button[aria-label="Variants"]')).toBeNull();
  });

  it("closes and hides the variant modal when the toolbar becomes disabled", async () => {
    const disabledMap = new SvelteMap<string, boolean>([["value", false]]);
    setInventory(structuredClone(inventory));
    render({}, disabledMap);
    await tick();

    const button = document.querySelector<HTMLButtonElement>('button[aria-label="Variants"]')!;
    button.click();
    await tick();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    disabledMap.set("value", true);
    flushSync();
    await tick();

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(button.getAttribute("aria-expanded")).toBe("false");
  });

  it("opens the modal when the shared variant modal state opens", async () => {
    setInventory(structuredClone(inventory));
    render();
    await tick();

    variantModalState.open = true;
    flushSync();
    await tick();

    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(
      document
        .querySelector<HTMLButtonElement>('button[aria-label="Variants"]')!
        .getAttribute("aria-expanded"),
    ).toBe("true");
  });

  it("does not render the modal when disabled", async () => {
    setInventory(structuredClone(inventory));
    render({ disabled: true });
    await tick();

    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});

describe("Toolbar tile anchors", () => {
  it("renders camera and gizmo anchors as hidden non-interactive spans", async () => {
    render();
    await tick();

    const anchors = [...document.querySelectorAll<HTMLElement>(".tile-anchor")];
    expect(anchors).toHaveLength(2);
    for (const anchor of anchors) {
      expect(anchor.tagName).toBe("SPAN");
      expect(anchor.getAttribute("aria-hidden")).toBe("true");
      expect(anchor.hasAttribute("tabindex")).toBe(false);
      expect(anchor.getAttribute("role")).toBeNull();
      expect(anchor.querySelector("svg")).not.toBeNull();
    }
    const cameraAnchor = document.querySelector<HTMLElement>(".camera-tile .tile-anchor");
    expect(cameraAnchor).not.toBeNull();
    expect(cameraAnchor!.textContent?.trim()).toBe("View");
    const gizmoAnchor = document.querySelector<HTMLElement>(".gizmo-tile .tile-anchor");
    expect(gizmoAnchor).not.toBeNull();
    expect(gizmoAnchor!.textContent?.trim()).toBe("Gizmo");
  });

  it("uses the larger 16px icon size consistently across the toolbar", async () => {
    setInventory([
      {
        path: "/World/Chair",
        sets: [{ name: "look", authored_selection: "wood", options: ["wood", "metal"] }],
      },
    ]);
    render();
    await tick();

    const svgs = [...document.querySelectorAll<SVGElement>(".top-toolbar svg")];
    expect(svgs.length).toBeGreaterThan(0);
    for (const svg of svgs) {
      expect(svg.getAttribute("width")).toBe("16");
      expect(svg.getAttribute("height")).toBe("16");
    }
  });
});

describe("Toolbar compact labels", () => {
  it("keeps short category labels only", async () => {
    Object.assign(viewer, { triangleCount: 4_200 });
    render();
    await tick();

    const text = document.querySelector<HTMLDivElement>(".top-toolbar")!.textContent ?? "";
    for (const label of ["Undo", "Redo", "Reset View", "FOV", "Inertia", "Move", "Rotate", "Scale"]) {
      expect(text).not.toContain(label);
    }
    expect(text.replace(/\s+/g, " ").trim()).toBe("View Gizmo 4.2K");
  });
});

describe("Toolbar focus release", () => {
  it("drops focus from toolbar buttons on mouse clicks but not keyboard activation", async () => {
    render();
    await tick();

    const undo = document.querySelector<HTMLButtonElement>('[aria-label="Undo"]')!;
    undo.disabled = false;
    undo.focus();
    expect(document.activeElement).toBe(undo);

    // detail 1 = mouse click: the button blurs itself after acting.
    undo.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    await tick();
    expect(document.activeElement).not.toBe(undo);

    // detail 0 = keyboard activation: focus stays (roving-tabindex radios
    // and keyboard users rely on it).
    const radioBtn = radio("Move");
    radioBtn.focus();
    radioBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
    await tick();
    expect(document.activeElement).toBe(radioBtn);
  });
});
