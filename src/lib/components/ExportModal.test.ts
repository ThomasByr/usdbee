// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, unmount, tick } from "svelte";
import * as THREE from "three";
import ExportModal from "./ExportModal.svelte";
import ExportModalStackHarness from "./__tests__/export-modal-stack-harness.svelte";
import exportModalSource from "./ExportModal.svelte?raw";
import { renderState } from "#lib/render/renderState.svelte.js";

let instance: ReturnType<typeof mount> | null = null;

beforeEach(() => {
  document.body.innerHTML = "";
});

afterEach(() => {
  if (instance !== null) unmount(instance);
  instance = null;
});

function exportProps(onClose: () => void) {
  return {
    renderer: null,
    scene: null,
    camera: null,
    hasAnimation: false,
    animationDuration: 0,
    animationProgress: 0,
    previewAt: null,
    isExporting: false,
    exportProgress: 0,
    exportStage: "Exporting...",
    onClose,
    onExport: () => {},
  };
}

function pressEscape(): void {
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
}

describe("ExportModal shared keyboard ownership", () => {
  it("takes focus on open and closes on Escape from that initial focus", async () => {
    const onClose = vi.fn();
    instance = mount(ExportModal, { target: document.body, props: exportProps(onClose) });
    await tick();

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.contains(document.activeElement)).toBe(true);

    pressEscape();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("unwinds a stacked export modal before the lower shared modal", async () => {
    const onCloseLower = vi.fn();
    const onCloseExport = vi.fn();
    instance = mount(ExportModalStackHarness, {
      target: document.body,
      props: { onCloseLower, onCloseExport },
    });
    await tick();

    pressEscape();
    await tick();
    expect(onCloseExport).toHaveBeenCalledTimes(1);
    expect(onCloseLower).not.toHaveBeenCalled();

    pressEscape();
    await tick();
    expect(onCloseLower).toHaveBeenCalledTimes(1);
  });

  it("renders before reading the preview canvas", async () => {
    // The drawing buffer is not preserved: the preview read must follow a
    // render in the same task or it captures a cleared buffer.
    const log: string[] = [];
    const renderer = {
      domElement: {
        toDataURL: () => {
          log.push("read");
          return "data:image/png;base64,AA==";
        },
      },
      shadowMap: { autoUpdate: false, needsUpdate: false },
      render: () => {
        log.push("render");
      },
      getSize: (target: { set: (x: number, y: number) => void }) => target.set(100, 100),
      setSize: () => {},
      getClearAlpha: () => 1,
      getClearColor: (target: unknown) => target,
      setClearAlpha: () => {},
      setClearColor: () => {},
    };

    instance = mount(ExportModal, {
      target: document.body,
      props: {
        ...exportProps(() => {}),
        renderer: renderer as never,
        scene: new THREE.Scene(),
        camera: new THREE.PerspectiveCamera(),
      },
    });
    // The preview renders on a 50 ms debounce.
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(log.filter((entry) => entry === "read").length).toBeGreaterThan(0);
    log.forEach((entry, i) => {
      if (entry === "read") expect(log[i - 1]).toBe("render");
    });
  });

  it("sends default mp4 quality and loop metadata from the export request", async () => {
    let detail: Record<string, unknown> | null = null;
    const renderer = {
      domElement: { toDataURL: () => "data:image/png;base64,AA==" },
      shadowMap: { autoUpdate: false, needsUpdate: false },
      render: () => {},
      getSize: (target: { set: (x: number, y: number) => void }) => target.set(100, 100),
      setSize: () => {},
      getClearAlpha: () => 1,
      getClearColor: (target: unknown) => target,
      setClearAlpha: () => {},
      setClearColor: () => {},
    };

    instance = mount(ExportModal, {
      target: document.body,
      props: {
        ...exportProps(() => {}),
        renderer: renderer as never,
        scene: new THREE.Scene(),
        camera: new THREE.PerspectiveCamera(),
        hasAnimation: true,
        onExport: (request: Record<string, unknown>) => (detail = request),
      },
    });
    await tick();

    const mp4 = Array.from(document.querySelectorAll<HTMLButtonElement>(".format-btn")).find(
      (button) => button.textContent?.trim() === "mp4",
    );
    expect(mp4).not.toBeUndefined();
    mp4!.click();
    await tick();

    document.querySelector<HTMLButtonElement>(".export-btn.confirm")!.click();
    await tick();
    expect(detail).not.toBeNull();
    expect(detail!.quality).toBe(0.5);
    expect(detail!.loop).toBe(false);
  });

  it("sends the mp4 quality slider and auto-replay checkbox values", async () => {
    let detail: Record<string, unknown> | null = null;
    const renderer = {
      domElement: { toDataURL: () => "data:image/png;base64,AA==" },
      shadowMap: { autoUpdate: false, needsUpdate: false },
      render: () => {},
      getSize: (target: { set: (x: number, y: number) => void }) => target.set(100, 100),
      setSize: () => {},
      getClearAlpha: () => 1,
      getClearColor: (target: unknown) => target,
      setClearAlpha: () => {},
      setClearColor: () => {},
    };

    instance = mount(ExportModal, {
      target: document.body,
      props: {
        ...exportProps(() => {}),
        renderer: renderer as never,
        scene: new THREE.Scene(),
        camera: new THREE.PerspectiveCamera(),
        hasAnimation: true,
        onExport: (request: Record<string, unknown>) => (detail = request),
      },
    });
    await tick();

    const mp4 = Array.from(document.querySelectorAll<HTMLButtonElement>(".format-btn")).find(
      (button) => button.textContent?.trim() === "mp4",
    );
    mp4!.click();
    await tick();

    const slider = document.querySelector<HTMLInputElement>("#mp4_quality_slider");
    expect(slider).not.toBeNull();
    slider!.value = "0.8";
    slider!.dispatchEvent(new Event("input", { bubbles: true }));

    const loopLabel = Array.from(document.querySelectorAll<HTMLLabelElement>("label")).find((label) =>
      label.textContent?.includes("Auto-Replay Playback Metadata"),
    );
    expect(loopLabel).not.toBeUndefined();
    const checkbox = loopLabel!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();

    document.querySelector<HTMLButtonElement>(".export-btn.confirm")!.click();
    await tick();
    expect(detail).not.toBeNull();
    expect(detail!.quality).toBe(0.8);
    expect(detail!.loop).toBe(true);
  });

  it("shows two progress bars for mp4 and one for png/jpg", async () => {
    instance = mount(ExportModal, {
      target: document.body,
      props: {
        ...exportProps(() => {}),
        isExporting: true,
        hasAnimation: true,
        exportStage: "Encoding MP4...",
        exportProgress: 100,
        renderStage: "Rendering Frames...",
        renderProgress: 42,
      },
    });
    await tick();

    const footerText = () => document.querySelector(".export-footer")!.textContent!.replace(/\s+/g, " ");
    expect(document.querySelectorAll(".export-progress-bar")).toHaveLength(1);
    expect(footerText()).toContain("Encoding MP4... 100%");

    const formatButton = (name: string) =>
      Array.from(document.querySelectorAll<HTMLButtonElement>(".format-btn")).find(
        (button) => button.textContent?.trim() === name,
      )!;

    for (const other of ["jpg", "png"]) {
      formatButton(other).click();
      await tick();
      expect(document.querySelectorAll(".export-progress-bar")).toHaveLength(1);
    }

    formatButton("mp4").click();
    await tick();
    expect(document.querySelectorAll(".export-progress-bar")).toHaveLength(2);
    expect(footerText()).toContain("Rendering Frames... 42%");
    expect(footerText()).toContain("Encoding MP4... 100%");
    const widths = Array.from(document.querySelectorAll<HTMLElement>(".export-progress-bar > div")).map(
      (bar) => bar.style.width,
    );
    expect(widths).toEqual(["42%", "100%"]);
  });

  it("uses a solid theme-aware preview badge", async () => {
    instance = mount(ExportModal, { target: document.body, props: exportProps(() => {}) });
    await tick();

    const badgeRule = exportModalSource.match(/\.preview-badge\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(badgeRule).toContain("background: var(--accent);");
    expect(badgeRule).toContain("color: var(--accent-contrast);");
    expect(badgeRule).not.toContain("shortcut:");
  });
});

describe("export sound checkbox", () => {
  function fakeRenderer() {
    return {
      domElement: { toDataURL: () => "data:image/png;base64,AA==" },
      shadowMap: { autoUpdate: false, needsUpdate: false },
      render: () => {},
      getSize: (target: { set: (x: number, y: number) => void }) => target.set(100, 100),
      setSize: () => {},
      getClearAlpha: () => 1,
      getClearColor: (target: unknown) => target,
      setClearAlpha: () => {},
      setClearColor: () => {},
    } as never;
  }

  async function mountMp4(onExport: (request: Record<string, unknown>) => void = () => {}) {
    instance = mount(ExportModal, {
      target: document.body,
      props: {
        ...exportProps(() => {}),
        renderer: fakeRenderer(),
        scene: new THREE.Scene(),
        camera: new THREE.PerspectiveCamera(),
        hasAnimation: true,
        onExport,
      },
    });
    await tick();
    const mp4 = Array.from(document.querySelectorAll<HTMLButtonElement>(".format-btn")).find(
      (button) => button.textContent?.trim() === "mp4",
    );
    expect(mp4).not.toBeUndefined();
    mp4!.click();
    await tick();
  }

  function exportSoundLabel(): HTMLLabelElement | undefined {
    return Array.from(document.querySelectorAll<HTMLLabelElement>("label")).find((label) =>
      label.textContent?.includes("Export sound"),
    );
  }

  beforeEach(() => {
    renderState.hasAudio = false;
  });

  afterEach(() => {
    renderState.hasAudio = false;
  });

  it("renders the export sound checkbox ticked by default when the stage has audio", async () => {
    renderState.hasAudio = true;
    await mountMp4();

    const checkbox = exportSoundLabel()?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(checkbox).not.toBeUndefined();
    expect(checkbox!.checked).toBe(true);
  });

  it("hides the export sound checkbox when the stage has no audio", async () => {
    await mountMp4();

    expect(exportSoundLabel()).toBeUndefined();
  });

  it("flows the export sound flag into the export request", async () => {
    renderState.hasAudio = true;
    let detail: Record<string, unknown> | null = null;
    await mountMp4((request) => (detail = request));

    document.querySelector<HTMLButtonElement>(".export-btn.confirm")!.click();
    await tick();
    expect(detail).not.toBeNull();
    expect(detail!.exportSound).toBe(true);

    const checkbox = exportSoundLabel()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    checkbox.checked = false;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();

    document.querySelector<HTMLButtonElement>(".export-btn.confirm")!.click();
    await tick();
    expect(detail!.exportSound).toBe(false);
  });
});
