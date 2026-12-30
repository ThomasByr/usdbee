import { describe, expect, it } from "vitest";
import { nextSelectionPaths, toggleSelectionPath } from "./selectionModel";

describe("nextSelectionPaths", () => {
  it("clears on an empty path even when additive", () => {
    expect(nextSelectionPaths([], null, true)).toEqual([]);
    expect(nextSelectionPaths(["/A"], null, true)).toEqual([]);
  });

  it("replaces the selection on a plain click", () => {
    expect(nextSelectionPaths(["/A", "/B"], "/C", false)).toEqual(["/C"]);
  });

  it("adds to or removes from the selection on a modifier click", () => {
    expect(nextSelectionPaths(["/A"], "/B", true)).toEqual(["/A", "/B"]);
    expect(nextSelectionPaths(["/A", "/B"], "/A", true)).toEqual(["/B"]);
  });
});

describe("toggleSelectionPath", () => {
  it("selects the first path as primary", () => {
    expect(toggleSelectionPath([], null, "/A")).toEqual({ paths: ["/A"], primary: "/A" });
  });

  it("sets the clicked path as primary when adding", () => {
    expect(toggleSelectionPath(["/A"], "/A", "/B")).toEqual({
      paths: ["/A", "/B"],
      primary: "/B",
    });
  });

  it("falls back to the last remaining path when removing the primary", () => {
    expect(toggleSelectionPath(["/A", "/B", "/C"], "/B", "/B")).toEqual({
      paths: ["/A", "/C"],
      primary: "/C",
    });
  });

  it("keeps the primary when removing a non-primary path", () => {
    expect(toggleSelectionPath(["/A", "/B"], "/A", "/B")).toEqual({
      paths: ["/A"],
      primary: "/A",
    });
  });

  it("clears the primary when the last path is removed", () => {
    expect(toggleSelectionPath(["/A"], "/A", "/A")).toEqual({ paths: [], primary: null });
  });
});
