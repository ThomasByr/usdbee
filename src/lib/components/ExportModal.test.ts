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

describe("export resolution and aspect ratio", () => {
  function createHarness() {
    const sizes: Array<[number, number]> = [];
    const aspects: number[] = [];
    const renderer = {
      domElement: { toDataURL: () => "data:image/png;base64,AA==" },
      shadowMap: { autoUpdate: false, needsUpdate: false },
      render: (_scene: unknown, camera: { aspect: number }) => aspects.push(camera.aspect),
      getSize: (target: { set: (x: number, y: number) => void }) => target.set(100, 100),
      setSize: (x: number, y: number) => sizes.push([x, y]),
      getClearAlpha: () => 1,
      getClearColor: (target: unknown) => target,
      setClearAlpha: () => {},
      setClearColor: () => {},
    };
    let detail: Record<string, unknown> | null = null;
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
    return { sizes, aspects, detail: () => detail };
  }

  function trigger(label: string): HTMLButtonElement {
    const button = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    expect(button).not.toBeNull();
    return button!;
  }

  async function selectOption(label: string, value: string): Promise<void> {
    trigger(label).click();
    await tick();
    const option = document.querySelector<HTMLButtonElement>(`[role="option"][data-value="${value}"]`);
    expect(option).not.toBeNull();
    option!.click();
    await tick();
  }

  function noteText(): string {
    const note = document.querySelector<HTMLElement>(".resolution-note");
    expect(note).not.toBeNull();
    return note!.textContent!.replace(/\s+/g, " ").trim();
  }

  it("renders 1080p and 16:9 by default with the computed note", async () => {
    createHarness();
    await tick();

    expect(trigger("Resolution").textContent).toContain("1080p");
    expect(trigger("Aspect Ratio").textContent).toContain("16:9");
    expect(noteText()).toBe("Exports at 1920 × 1080");
  });

  it("sends the default 1920x1080 pair to the export start call", async () => {
    const harness = createHarness();
    await tick();

    document.querySelector<HTMLButtonElement>(".export-btn.confirm")!.click();
    await tick();
    expect(harness.detail()!.resolution).toEqual({ width: 1920, height: 1080 });
  });

  it("computes width for every ratio at 1080p", async () => {
    createHarness();
    await tick();

    const expected: Array<[string, number]> = [
      ["1:1", 1080],
      ["5:4", 1350],
      ["4:3", 1440],
      ["16:10", 1728],
      ["16:9", 1920],
      ["2:1", 2160],
      ["24:9", 2880],
      ["32:9", 3840],
    ];
    for (const [ratio, width] of expected) {
      await selectOption("Aspect Ratio", ratio);
      expect(noteText()).toBe(`Exports at ${width} × 1080`);
    }
  });

  it("updates the note for 1440p at 24:9", async () => {
    createHarness();
    await tick();

    await selectOption("Resolution", "1440");
    await selectOption("Aspect Ratio", "24:9");
    expect(noteText()).toBe("Exports at 3840 × 1440");
  });

  it("rounds 480 at 32:9 to a 1707 width", async () => {
    createHarness();
    await tick();

    await selectOption("Resolution", "480");
    await selectOption("Aspect Ratio", "32:9");
    expect(noteText()).toBe("Exports at 1707 × 480");
  });

  it("feeds the same computed pair to preview and export", async () => {
    const harness = createHarness();
    await tick();

    await selectOption("Resolution", "1440");
    await selectOption("Aspect Ratio", "4:3");
    harness.sizes.length = 0;
    harness.aspects.length = 0;
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(harness.sizes).toContainEqual([1920, 1440]);
    expect(harness.aspects).toContain(1920 / 1440);

    document.querySelector<HTMLButtonElement>(".export-btn.confirm")!.click();
    await tick();
    expect(harness.detail()!.resolution).toEqual({ width: 1920, height: 1440 });
  });

  it("uses the same pair for jpg, png and mp4", async () => {
    const harness = createHarness();
    await tick();

    await selectOption("Resolution", "1440");
    await selectOption("Aspect Ratio", "1:1");

    for (const format of ["jpg", "png", "mp4"]) {
      const button = Array.from(document.querySelectorAll<HTMLButtonElement>(".format-btn")).find(
        (candidate) => candidate.textContent?.trim() === format,
      );
      expect(button).not.toBeUndefined();
      button!.click();
      await tick();

      document.querySelector<HTMLButtonElement>(".export-btn.confirm")!.click();
      await tick();
      expect(harness.detail()!.format).toBe(format);
      expect(harness.detail()!.resolution).toEqual({ width: 1440, height: 1440 });
    }
  });

  it("removes the old fixed-pair resolution options", async () => {
    createHarness();
    await tick();

    trigger("Resolution").click();
    await tick();
    const resolutionValues = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]')).map(
      (option) => option.dataset.value,
    );
    expect(resolutionValues).toEqual(["480", "720", "1080", "1440", "2160"]);
    expect(document.querySelector('[data-value="2560x1440"]')).toBeNull();
    trigger("Resolution").click();
    await tick();

    trigger("Aspect Ratio").click();
    await tick();
    const ratioLabels = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]')).map(
      (option) => option.textContent?.trim(),
    );
    expect(ratioLabels).toEqual(["1:1", "5:4", "4:3", "16:10", "16:9", "2:1", "24:9", "32:9"]);
  });
});
