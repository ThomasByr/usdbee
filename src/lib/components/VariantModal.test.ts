// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { mount, unmount, tick } from "svelte";
import type { PrimVariantSets } from "$lib/stage/types";
import VariantModal from "./VariantModal.svelte";

const mocks = vi.hoisted(() => ({
  variantInventory: [] as PrimVariantSets[],
  setVariantSelectionAt: vi.fn(),
}));

vi.mock("$lib/stage/stageState.svelte", () => ({
  stageState: {
    get variantInventory() {
      return mocks.variantInventory;
    },
    setVariantSelectionAt: mocks.setVariantSelectionAt,
  },
}));

const inventory: PrimVariantSets[] = [
  {
    path: "/World/Chair",
    sets: [
      {
        name: "look",
        authored_selection: "wood",
        options: ["wood", "metal", "fabric"],
      },
    ],
  },
  {
    path: "/World/Table",
    sets: [
      {
        name: "material",
        authored_selection: null,
        options: ["oak", "glass"],
      },
    ],
  },
];

let instance: ReturnType<typeof mount> | null = null;
let onClose: Mock<() => void>;

beforeEach(() => {
  mocks.variantInventory = structuredClone(inventory);
  mocks.setVariantSelectionAt.mockReset().mockResolvedValue(null);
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

describe("VariantModal rendering", () => {
  it("groups variant sets by prim path and shows the current selection", async () => {
    open();
    await tick();

    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.querySelector("h3")?.textContent).toBe("Variants");

    const paths = [...document.querySelectorAll(".variant-modal-path")].map((el) => el.textContent?.trim());
    expect(paths).toEqual(["/World/Chair", "/World/Table"]);

    const wood = option("/World/Chair", "look", "wood");
    const metal = option("/World/Chair", "look", "metal");
    expect(wood.getAttribute("role")).toBe("radio");
    expect(wood.getAttribute("aria-checked")).toBe("true");
    expect(wood.querySelector(".variant-modal-mark")).not.toBeNull();
    expect(metal.getAttribute("aria-checked")).toBe("false");
    expect(metal.querySelector(".variant-modal-mark")).toBeNull();

    expect(setRow("/World/Chair", "look").querySelector('[role="radiogroup"]')).not.toBeNull();

    const none = option("/World/Table", "material", "(none)");
    expect(none.getAttribute("aria-checked")).toBe("true");
    expect(none.querySelector(".variant-modal-mark")).not.toBeNull();
  });

  it("renders a safe empty message when there is no inventory", async () => {
    mocks.variantInventory = [];
    open();
    await tick();

    const body = document.querySelector(".variant-modal-body")!;
    expect(body.textContent).toContain("no variant");
    expect(body.querySelector('[role="radiogroup"]')).toBeNull();
  });
});

describe("VariantModal keyboard navigation", () => {
  it("uses roving tabindex within each radiogroup", async () => {
    open();
    await tick();

    const wood = option("/World/Chair", "look", "wood");
    expect(wood.tabIndex).toBe(0);
    for (const label of ["(none)", "metal", "fabric"]) {
      expect(option("/World/Chair", "look", label).tabIndex).toBe(-1);
    }

    expect(option("/World/Table", "material", "(none)").tabIndex).toBe(0);
    expect(option("/World/Table", "material", "oak").tabIndex).toBe(-1);
  });

  it("falls back to the first option when the selection is not listed", async () => {
    mocks.variantInventory = [
      {
        path: "/World/Lamp",
        sets: [{ name: "shade", authored_selection: "missing", options: ["cream", "dark"] }],
      },
    ];
    open();
    await tick();

    expect(option("/World/Lamp", "shade", "(none)").tabIndex).toBe(0);
    expect(option("/World/Lamp", "shade", "cream").tabIndex).toBe(-1);
  });

  it("moves focus and selects with arrow keys, Home and End", async () => {
    open();
    await tick();

    const wood = option("/World/Chair", "look", "wood");
    const metal = option("/World/Chair", "look", "metal");
    const fabric = option("/World/Chair", "look", "fabric");
    const none = option("/World/Chair", "look", "(none)");

    wood.focus();
    wood.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await settle();
    expect(document.activeElement).toBe(metal);
    expect(mocks.setVariantSelectionAt).toHaveBeenLastCalledWith("/World/Chair", "look", "metal");

    metal.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await settle();
    expect(document.activeElement).toBe(fabric);
    expect(mocks.setVariantSelectionAt).toHaveBeenLastCalledWith("/World/Chair", "look", "fabric");

    fabric.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await settle();
    expect(document.activeElement).toBe(none);
    expect(mocks.setVariantSelectionAt).toHaveBeenLastCalledWith("/World/Chair", "look", null);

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

    const wood = option("/World/Chair", "look", "wood");
    wood.click();
    await tick();

    wood.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await tick();
    expect(mocks.setVariantSelectionAt).toHaveBeenCalledTimes(1);
    expect(document.activeElement).not.toBe(option("/World/Chair", "look", "metal"));

    resolve(null);
    await settle();
  });
});

describe("VariantModal selection", () => {
  it("calls setVariantSelectionAt with exact path, set and option", async () => {
    open();
    await tick();

    option("/World/Chair", "look", "metal").click();
    await tick();

    expect(mocks.setVariantSelectionAt).toHaveBeenCalledWith("/World/Chair", "look", "metal");
  });

  it("passes null for the (none) option", async () => {
    open();
    await tick();

    option("/World/Chair", "look", "(none)").click();
    await tick();

    expect(mocks.setVariantSelectionAt).toHaveBeenCalledWith("/World/Chair", "look", null);
  });

  it("shows the backend error inline and clears it after a successful selection", async () => {
    mocks.setVariantSelectionAt
      .mockResolvedValueOnce("invalid variant selection")
      .mockResolvedValueOnce(null);
    open();
    await tick();

    option("/World/Chair", "look", "metal").click();
    await settle();

    const row = setRow("/World/Chair", "look");
    expect(row.querySelector(".variant-modal-error")?.textContent).toContain("invalid variant selection");
    expect(setRow("/World/Table", "material").querySelector(".variant-modal-error")).toBeNull();

    option("/World/Chair", "look", "fabric").click();
    await settle();

    expect(setRow("/World/Chair", "look").querySelector(".variant-modal-error")).toBeNull();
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

    option("/World/Chair", "look", "metal").click();
    await tick();

    const pendingRow = setRow("/World/Chair", "look");
    for (const button of pendingRow.querySelectorAll<HTMLButtonElement>('[role="radio"]')) {
      expect(button.disabled).toBe(true);
    }
    expect(option("/World/Table", "material", "oak").disabled).toBe(false);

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
