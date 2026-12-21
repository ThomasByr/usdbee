// @vitest-environment happy-dom
// The bar mirrors the startup decision: it shows only when the backend turned
// hardware compositing off on its own, and it goes away when the user says so.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";

import CompatNotice from "./CompatNotice.svelte";
import { compatState, setBannerEnabled, type CompatReport } from "#lib/state/compatState.svelte.js";

const report: CompatReport = {
  mode: "auto",
  applied: true,
  forced: false,
  reason: "WebKitGTK fence leak on NVIDIA + X11",
  distro_label: "Debian 13",
  nvidia_version: "550.54",
  webkit_version: "2.44.2",
  x11: true,
  debian_family: true,
};

let host: HTMLElement;
let component: ReturnType<typeof mount>;

function render(props: { onOpenRenderingSettings?: () => void } = {}) {
  component = mount(CompatNotice, { target: host, props });
  flushSync();
}

beforeEach(() => {
  compatState.report = null;
  compatState.dismissed = false;
  setBannerEnabled(true);
  host = document.createElement("div");
  document.body.appendChild(host);
});

afterEach(() => {
  if (component) unmount(component);
  host.remove();
});

describe("CompatNotice", () => {
  it("renders nothing when the notice is not visible", () => {
    compatState.report = { ...report, applied: false };
    render();
    expect(host.querySelector(".compat-notice")).toBeNull();
  });

  it("renders nothing without a report", () => {
    compatState.report = null;
    render();
    expect(host.querySelector(".compat-notice")).toBeNull();
  });

  it("renders nothing when the mode is forced", () => {
    compatState.report = { ...report, mode: "on", applied: false, forced: true };
    render();
    expect(host.querySelector(".compat-notice")).toBeNull();
  });

  it("keeps the live region free of controls", () => {
    compatState.report = report;
    render();

    const status = host.querySelector('[role="status"]')!;
    expect(status).not.toBeNull();
    expect(status.querySelector("button")).toBeNull();
    expect(host.querySelector(".compat-notice")!.getAttribute("role")).toBeNull();
    // The actions row is a sibling: the announcement never reads out buttons.
    expect(status.contains(host.querySelector(".compat-actions"))).toBe(false);
  });

  it("still reads as a sentence when the reason is empty", () => {
    compatState.report = { ...report, reason: "" };
    render();

    const reason = host.querySelector(".compat-reason")!;
    expect(reason.textContent!.trim()).toBe("Hardware compositing is off.");
  });

  it("renders the reason line when auto decided to disable", () => {
    compatState.report = report;
    render();

    const bar = host.querySelector(".compat-notice")!;
    expect(bar.textContent).toContain(report.reason);
  });

  it("does not repeat a prefix the backend reason already carries", () => {
    compatState.report = { ...report, reason: "Hardware compositing is off: leaks GPU fences." };
    render();

    const reason = host.querySelector(".compat-reason")!;
    expect(reason.textContent!.trim()).toBe("Hardware compositing is off: leaks GPU fences.");
    expect(reason.textContent!.match(/Hardware compositing is off:/g)!.length).toBe(1);
  });

  it("dismisses on the close button", () => {
    compatState.report = report;
    render();

    const dismiss = host.querySelector<HTMLButtonElement>(".compat-notice button.dismiss")!;
    expect(dismiss.getAttribute("aria-label")).toBe("Dismiss");
    dismiss.click();
    flushSync();

    expect(compatState.dismissed).toBe(true);
    expect(host.querySelector(".compat-notice")).toBeNull();
  });

  it("hides for good from the do-not-show-again button", () => {
    compatState.report = report;
    render();

    const buttons = [...host.querySelectorAll<HTMLButtonElement>(".compat-notice button")];
    const hide = buttons.find((b) => b.textContent!.trim() === "Do not show again")!;
    expect(hide).toBeDefined();
    expect(hide.getAttribute("aria-label")).toBeNull();
    // Between the settings button and the close button.
    expect(buttons.indexOf(hide)).toBe(1);

    hide.click();
    flushSync();

    expect(compatState.bannerEnabled).toBe(false);
    expect(host.querySelector(".compat-notice")).toBeNull();
  });

  it("keeps the preference from the close button, which only lasts the session", () => {
    compatState.report = report;
    render();

    host.querySelector<HTMLButtonElement>(".compat-notice button.dismiss")!.click();
    flushSync();

    expect(compatState.dismissed).toBe(true);
    expect(compatState.bannerEnabled).toBe(true);
    expect(host.querySelector(".compat-notice")).toBeNull();
  });

  it("renders nothing when the banner is turned off", () => {
    compatState.report = report;
    setBannerEnabled(false);
    render();

    expect(host.querySelector(".compat-notice")).toBeNull();
  });

  it("calls onOpenRenderingSettings from the rendering settings button", () => {
    compatState.report = report;
    const onOpenRenderingSettings = vi.fn();
    render({ onOpenRenderingSettings });

    const settings = [...host.querySelectorAll<HTMLButtonElement>(".compat-notice button")].find(
      (b) => b.textContent!.trim() === "Rendering settings",
    )!;
    settings.click();

    expect(onOpenRenderingSettings).toHaveBeenCalledTimes(1);
  });
});
