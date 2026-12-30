import { describe, expect, it } from "vitest";

import { formatGizmoErrorChip, shouldApplyGizmoModeShortcut } from "./gizmoControlsModel";

describe("formatGizmoErrorChip", () => {
  it("returns null for empty errors", () => {
    expect(formatGizmoErrorChip(null)).toBeNull();
    expect(formatGizmoErrorChip("")).toBeNull();
  });

  it("keeps short errors intact", () => {
    const message = "gizmo does not support xformOp:flip";
    expect(formatGizmoErrorChip(message)).toEqual({ text: message, title: message });
  });

  it("truncates long errors to maxLen with an ellipsis and full title", () => {
    const long = "e".repeat(100);
    const chip = formatGizmoErrorChip(long);
    expect(chip).not.toBeNull();
    expect(chip!.text.length).toBe(64);
    expect(chip!.text.endsWith("…")).toBe(true);
    expect(chip!.title).toBe(long);
  });
});

describe("shouldApplyGizmoModeShortcut", () => {
  it("allows mode shortcuts without a selection regardless of the gate", () => {
    expect(shouldApplyGizmoModeShortcut(false, false)).toBe(true);
    expect(shouldApplyGizmoModeShortcut(false, true)).toBe(true);
  });

  it("follows the gate when a prim is selected", () => {
    expect(shouldApplyGizmoModeShortcut(true, true)).toBe(true);
    expect(shouldApplyGizmoModeShortcut(true, false)).toBe(false);
  });
});

describe("mode dragging guard and chip message resolution", () => {
  it("blocks gizmo mode switch while gizmo is dragging for any selection or gate", async () => {
    const mod = (await import("./gizmoControlsModel")) as any;
    const f = mod.shouldApplyGizmoModeShortcut as (
      hasSelection: boolean,
      gateAttachable: boolean,
      gizmoDragging?: boolean,
    ) => boolean;
    const pairs = [
      [true, true],
      [true, false],
      [false, true],
      [false, false],
    ];
    for (const [hasSelection, gateAttachable] of pairs) {
      expect(f(hasSelection, gateAttachable, true)).toBe(false);
    }
  });

  it("allows mode switch when not dragging and keeps default 2-arg behavior (passing control)", async () => {
    const mod = (await import("./gizmoControlsModel")) as any;
    const f = mod.shouldApplyGizmoModeShortcut as (
      hasSelection: boolean,
      gateAttachable: boolean,
      gizmoDragging?: boolean,
    ) => boolean;
    expect(f(true, true, false)).toBe(true);
    expect(f(true, false, false)).toBe(false);
    expect(f(false, false, false)).toBe(true);
    expect(f(true, true)).toBe(true);
    expect(f(true, false)).toBe(false);
    expect(f(false, false)).toBe(true);
  });

  it("resolveGizmoChipMessage gives own error precedence over gate and dismissed values", async () => {
    const mod = (await import("./gizmoControlsModel")) as any;
    const r = mod.resolveGizmoChipMessage as (
      error: string | null,
      gateMessage: string | null,
      dismissedGateMessage: string | null,
    ) => string | null;
    expect(r("own err", "gate msg", null)).toBe("own err");
    expect(r("own err", "gate msg", "gate msg")).toBe("own err");
  });

  it("resolveGizmoChipMessage shows gate message when present and not equal to dismissed value", async () => {
    const mod = (await import("./gizmoControlsModel")) as any;
    const r = mod.resolveGizmoChipMessage as (
      error: string | null,
      gateMessage: string | null,
      dismissedGateMessage: string | null,
    ) => string | null;
    expect(r(null, "gate msg", null)).toBe("gate msg");
    expect(r(null, "gate msg", "different gate")).toBe("gate msg");
  });

  it("resolveGizmoChipMessage hides chip when no own error and gate message was dismissed", async () => {
    const mod = (await import("./gizmoControlsModel")) as any;
    const r = mod.resolveGizmoChipMessage as (
      error: string | null,
      gateMessage: string | null,
      dismissedGateMessage: string | null,
    ) => string | null;
    expect(r(null, "gate msg", "gate msg")).toBeNull();
  });

  it("resolveGizmoChipMessage returns null when both messages are null regardless of dismissed value", async () => {
    const mod = (await import("./gizmoControlsModel")) as any;
    const r = mod.resolveGizmoChipMessage as (
      error: string | null,
      gateMessage: string | null,
      dismissedGateMessage: string | null,
    ) => string | null;
    expect(r(null, null, null)).toBeNull();
    expect(r(null, null, "old gate")).toBeNull();
  });
});
