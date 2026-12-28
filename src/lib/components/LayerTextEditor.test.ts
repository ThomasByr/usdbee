import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLayerTextEditor, type LayerTextEditorPort } from "#lib/state/layerTextEditor.svelte.js";
import { layerDisplayName } from "#lib/stage/layerText.js";
import { stageState } from "#lib/stage/stageState.svelte.js";
import type { LayerInfo } from "#lib/stage/types.js";

const sharedLayer: LayerInfo = {
  identifier: "/scene/root.usda",
  original_path: "/scene/root.usda",
  is_session: false,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function createPort(overrides: Partial<LayerTextEditorPort> = {}): LayerTextEditorPort {
  return {
    listStageLayers: vi.fn().mockResolvedValue([]),
    exportLayerText: vi.fn().mockResolvedValue(""),
    importLayerText: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

beforeEach(() => {
  stageState.activeStageId = 1;
});

afterEach(() => {
  stageState.activeStageId = 0;
});

describe("LayerTextEditor stage switch", () => {
  it("ignores a layer list from the previous stage", async () => {
    const staleLayers = deferred<LayerInfo[]>();
    const port = createPort();
    vi.mocked(port.listStageLayers)
      .mockReturnValueOnce(staleLayers.promise)
      .mockResolvedValueOnce([sharedLayer]);
    vi.mocked(port.exportLayerText).mockResolvedValueOnce("stage two text");
    const editor = createLayerTextEditor(port);

    void editor.refreshLayers();
    expect(port.listStageLayers).toHaveBeenCalledWith(1);

    stageState.activeStageId = 2;
    void editor.refreshLayers();
    await vi.waitFor(() => expect(editor.text).toBe("stage two text"));

    staleLayers.resolve([{ ...sharedLayer, identifier: "/scene/stale.usda" }]);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(editor.selectedId).toBe(sharedLayer.identifier);
    expect(layerDisplayName(editor.layers[0]!)).toBe(layerDisplayName(sharedLayer));
    expect(editor.text).toBe("stage two text");
  });

  it("ignores layer text from the previous stage", async () => {
    const staleText = deferred<string>();
    const port = createPort();
    vi.mocked(port.listStageLayers).mockResolvedValue([sharedLayer]);
    vi.mocked(port.exportLayerText)
      .mockReturnValueOnce(staleText.promise)
      .mockResolvedValueOnce("stage two text");
    const editor = createLayerTextEditor(port);

    void editor.refreshLayers();
    await vi.waitFor(() => expect(port.exportLayerText).toHaveBeenCalledWith(1, sharedLayer.identifier));

    stageState.activeStageId = 2;
    void editor.refreshLayers();
    await vi.waitFor(() => expect(editor.text).toBe("stage two text"));

    staleText.resolve("stage one stale text");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(editor.text).toBe("stage two text");
  });

  it("discards an unapplied draft on a stage switch with an identical layer identifier", async () => {
    const port = createPort();
    vi.mocked(port.listStageLayers).mockResolvedValue([sharedLayer]);
    vi.mocked(port.exportLayerText)
      .mockResolvedValueOnce("stage one text")
      .mockResolvedValueOnce("stage two text");
    const editor = createLayerTextEditor(port);

    void editor.refreshLayers();
    await vi.waitFor(() => expect(editor.text).toBe("stage one text"));

    // An unapplied edit is sitting in the editor.
    editor.text = "draft stage one";

    // Tab switch: stage 2 (a different stage) has a layer with the SAME
    // identifier. The old draft must not present itself as stage 2's text.
    stageState.activeStageId = 2;
    void editor.refreshLayers();

    await vi.waitFor(() => expect(editor.text).toBe("stage two text"));
    expect(port.exportLayerText).toHaveBeenCalledWith(2, sharedLayer.identifier);
  });

  it("keeps post-submit typing dirty after save", async () => {
    const port = createPort();
    vi.mocked(port.listStageLayers).mockResolvedValue([sharedLayer]);
    vi.mocked(port.exportLayerText).mockResolvedValueOnce("A");
    const editor = createLayerTextEditor(port);
    void editor.refreshLayers();
    await vi.waitFor(() => expect(editor.text).toBe("A"));
    const pending = deferred<undefined>();
    vi.mocked(port.importLayerText).mockReturnValueOnce(pending.promise);
    const save = editor.saveToStage();
    editor.text = "AB";
    pending.resolve(undefined);
    await save;
    expect(editor.text).toBe("AB");
    expect(editor.loadedText).toBe("A");
    expect(editor.draftDirty).toBe(true);
  });
});
