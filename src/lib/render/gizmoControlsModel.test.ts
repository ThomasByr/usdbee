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
