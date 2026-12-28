import { describe, expect, it } from "vitest";
import { stepKeyCapture, type KeyCaptureEvent, type KeyCaptureState } from "#lib/utils/keyRecorder.js";

const start: KeyCaptureState = { recording: true, pending: null };

function press(init: Omit<KeyCaptureEvent, "type">): KeyCaptureEvent {
  return { type: "keydown", ...init };
}

function release(init: Omit<KeyCaptureEvent, "type">): KeyCaptureEvent {
  return { type: "keyup", ...init };
}

function step(state: KeyCaptureState, event: KeyCaptureEvent) {
  return stepKeyCapture(state, event);
}

describe("KeyRecorder", () => {
  it("captures a ctrl combo as mod+<key>", () => {
    const result = step(start, press({ key: "p", ctrlKey: true }));
    expect(result.binding).toBe("mod+p");
    expect(result.state.recording).toBe(false);
  });

  it("captures a plain key lowercased", () => {
    const result = step(start, press({ key: "K" }));
    expect(result.binding).toBe("k");
    expect(result.state.recording).toBe(false);
  });

  it("records a lone modifier on its release, not on its press", () => {
    const pressed = step(start, press({ key: "Shift" }));
    expect(pressed.binding).toBeNull();
    expect(pressed.state).toEqual({ recording: true, pending: "shift" });

    const released = step(pressed.state, release({ key: "Shift" }));
    expect(released.binding).toBe("shift");
    expect(released.state.recording).toBe(false);
  });

  it("records a modifier pressed before a chord key", () => {
    const control = step(start, press({ key: "Control" }));
    expect(control.binding).toBeNull();
    const chord = step(control.state, press({ key: "p", ctrlKey: true }));
    expect(chord.binding).toBe("mod+p");
  });

  it("records ctrl+shift+p as mod+p", () => {
    const control = step(start, press({ key: "Control" }));
    const shift = step(control.state, press({ key: "Shift" }));
    const chord = step(shift.state, press({ key: "p", ctrlKey: true, shiftKey: true }));
    expect(chord.binding).toBe("mod+p");
  });

  it("keeps recording when a chord cannot be expressed as a binding", () => {
    const result = step(start, press({ key: "G", altKey: true }));
    expect(result.binding).toBeNull();
    expect(result.state.recording).toBe(true);
    expect(result.handled).toBe(true);
  });

  it("records ctrl+shift combos, since a mod combo does not look at shift", () => {
    const result = step(start, press({ key: "P", ctrlKey: true, shiftKey: true }));
    expect(result.binding).toBe("mod+p");
    expect(result.state.recording).toBe(false);
  });

  it("records shift-held keys, so AZERTY digits are bindable", () => {
    const result = step(start, press({ key: "1", shiftKey: true }));
    expect(result.binding).toBe("1");
  });

  it("records ctrl+shift+tab as mod+shift+tab", () => {
    const control = step(start, press({ key: "Control" }));
    const shift = step(control.state, press({ key: "Shift" }));
    const chord = step(shift.state, press({ key: "Tab", ctrlKey: true, shiftKey: true }));
    expect(chord.binding).toBe("mod+shift+tab");
  });

  it("records Ctrl+Shift+Tab when WebKit reports Unidentified", () => {
    const result = step(start, press({ key: "Unidentified", code: "Tab", ctrlKey: true, shiftKey: true }));
    expect(result.binding).toBe("mod+shift+tab");
  });

  it("records ctrl+pagedown as mod+pagedown", () => {
    const result = step(start, press({ key: "PageDown", ctrlKey: true }));
    expect(result.binding).toBe("mod+pagedown");
  });

  it("cancels on Escape without changing the binding", () => {
    const result = step(start, press({ key: "Escape" }));
    expect(result.binding).toBeNull();
    expect(result.state.recording).toBe(false);
  });
});
