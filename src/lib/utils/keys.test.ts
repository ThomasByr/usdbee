// @vitest-environment happy-dom
// Binding matching for the configurable keybindings: a single key, or
// `mod+<key>` for the platform's command modifier.

import { describe, expect, it } from "vitest";
import { matchesBinding, shouldHandleGlobalKeydown } from "./keys";
import { keyToken } from "./keys";

function key(init: KeyboardEventInit & { key: string }): KeyboardEvent {
  return new KeyboardEvent("keydown", init);
}

describe("matchesBinding", () => {
  it("matches mod+p on Ctrl+P and Cmd+P, not on plain p", () => {
    expect(matchesBinding(key({ key: "p", ctrlKey: true }), "mod+p")).toBe(true);
    expect(matchesBinding(key({ key: "p", metaKey: true }), "mod+p")).toBe(true);
    expect(matchesBinding(key({ key: "p" }), "mod+p")).toBe(false);
  });

  it("is case-insensitive on the key", () => {
    expect(matchesBinding(key({ key: "P", ctrlKey: true }), "mod+p")).toBe(true);
    expect(matchesBinding(key({ key: "Z" }), "z")).toBe(true);
  });

  it('matches " " on Space alone', () => {
    expect(matchesBinding(key({ key: " " }), " ")).toBe(true);
    expect(matchesBinding(key({ key: " ", ctrlKey: true }), " ")).toBe(false);
  });

  it('matches "z" on plain z only', () => {
    expect(matchesBinding(key({ key: "z" }), "z")).toBe(true);
    expect(matchesBinding(key({ key: "z", ctrlKey: true }), "z")).toBe(false);
    expect(matchesBinding(key({ key: "z", metaKey: true }), "z")).toBe(false);
    expect(matchesBinding(key({ key: "z", altKey: true }), "z")).toBe(false);
  });

  it("matches named keys like shift", () => {
    expect(matchesBinding(key({ key: "Shift" }), "shift")).toBe(true);
    expect(matchesBinding(key({ key: "Shift", ctrlKey: true }), "shift")).toBe(false);
  });

  it("does not match a different key", () => {
    expect(matchesBinding(key({ key: "o", ctrlKey: true }), "mod+p")).toBe(false);
    expect(matchesBinding(key({ key: "q" }), "z")).toBe(false);
  });

  it("matches nothing for an empty binding", () => {
    expect(matchesBinding(key({ key: "p" }), "")).toBe(false);
  });

  it("matches mod+tab and rejects it while shift is held", () => {
    expect(matchesBinding(key({ key: "Tab", ctrlKey: true }), "mod+tab")).toBe(true);
    expect(matchesBinding(key({ key: "Tab", ctrlKey: true, shiftKey: true }), "mod+tab")).toBe(false);
  });

  it("matches mod+shift+tab only with shift", () => {
    expect(matchesBinding(key({ key: "Tab", ctrlKey: true, shiftKey: true }), "mod+shift+tab")).toBe(true);
    expect(matchesBinding(key({ key: "Tab", ctrlKey: true }), "mod+shift+tab")).toBe(false);
  });

  it("reads the physical code when WebKit reports Unidentified", () => {
    // Ctrl+Shift+Tab arrives as key "Unidentified" with code "Tab" on WebKitGTK.
    const e = key({ key: "Unidentified", code: "Tab", ctrlKey: true, shiftKey: true });
    expect(matchesBinding(e, "mod+shift+tab")).toBe(true);
    expect(matchesBinding(e, "mod+tab")).toBe(false);
    expect(matchesBinding(key({ key: "Unidentified", code: "KeyA", ctrlKey: true }), "mod+a")).toBe(true);
  });

  it("matches mod+pagedown and mod+pageup", () => {
    expect(matchesBinding(key({ key: "PageDown", ctrlKey: true }), "mod+pagedown")).toBe(true);
    expect(matchesBinding(key({ key: "PageUp", metaKey: true }), "mod+pageup")).toBe(true);
    expect(matchesBinding(key({ key: "PageDown" }), "mod+pagedown")).toBe(false);
  });

  it("rejects extra modifiers on a mod chord", () => {
    expect(matchesBinding(key({ key: "w", ctrlKey: true, shiftKey: true }), "mod+w")).toBe(false);
    expect(matchesBinding(key({ key: "w", ctrlKey: true, altKey: true }), "mod+w")).toBe(false);
  });

  it("keeps ignoring shift on a plain key binding", () => {
    expect(matchesBinding(key({ key: "1", shiftKey: true }), "1")).toBe(true);
  });

  it("matches a space token inside a chord", () => {
    expect(matchesBinding(key({ key: " ", ctrlKey: true, shiftKey: true }), "mod+shift+ ")).toBe(true);
  });

  it("rejects a trailing modifier prefix", () => {
    expect(matchesBinding(key({ key: "Tab", ctrlKey: true }), "mod+")).toBe(false);
    expect(matchesBinding(key({ key: "Tab", shiftKey: true }), "shift+")).toBe(false);
  });
});

describe("shouldHandleGlobalKeydown", () => {
  it("blocks every shortcut while a modal is open", () => {
    expect(
      shouldHandleGlobalKeydown({ modalOpen: true, paletteOpen: false, hasModifier: true, tagName: "BODY" }),
    ).toBe(false);
    expect(
      shouldHandleGlobalKeydown({
        modalOpen: true,
        paletteOpen: false,
        hasModifier: false,
        tagName: "BUTTON",
      }),
    ).toBe(false);
    expect(
      shouldHandleGlobalKeydown({
        modalOpen: true,
        paletteOpen: false,
        hasModifier: false,
        tagName: "INPUT",
      }),
    ).toBe(false);
  });

  it("keeps the palette, field and plain-key rules with no modal open", () => {
    expect(
      shouldHandleGlobalKeydown({
        modalOpen: false,
        paletteOpen: false,
        hasModifier: true,
        tagName: "BUTTON",
      }),
    ).toBe(true);
    expect(
      shouldHandleGlobalKeydown({
        modalOpen: false,
        paletteOpen: false,
        hasModifier: false,
        tagName: "BODY",
      }),
    ).toBe(true);
    expect(
      shouldHandleGlobalKeydown({
        modalOpen: false,
        paletteOpen: false,
        hasModifier: false,
        tagName: "INPUT",
      }),
    ).toBe(false);
    expect(
      shouldHandleGlobalKeydown({
        modalOpen: false,
        paletteOpen: false,
        hasModifier: false,
        tagName: "TEXTAREA",
      }),
    ).toBe(false);
    expect(
      shouldHandleGlobalKeydown({ modalOpen: false, paletteOpen: true, hasModifier: true, tagName: "BODY" }),
    ).toBe(false);
  });
});

describe("keyToken", () => {
  it("falls back to a lowercased physical code and tolerates a missing code", () => {
    expect(keyToken({ key: "Unidentified", code: "KeyA" })).toBe("a");
    expect(keyToken({ key: "Unidentified" })).toBe("");
  });
});
