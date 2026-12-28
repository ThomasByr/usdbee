import { exportLayerText, importLayerText, listStageLayers } from "#lib/platform/commands.js";
import type { LayerInfo } from "#lib/stage/types.js";
import { layerTextStageChangedAction } from "#lib/stage/layerText.js";
import { stageState } from "#lib/stage/stageState.svelte.js";

// The Task 6 text layer editor: pick a stage layer, edit its usda text in
// a plain textarea, save it back into the stage's in-memory layer. The
// backend parses first and refuses malformed text without touching the
// stage; a valid import never writes any file (saving stays the only
// disk-writing flow).

export interface LayerTextEditorPort {
  listStageLayers: (stageId: number) => Promise<LayerInfo[]>;
  exportLayerText: (stageId: number, identifier: string) => Promise<string>;
  importLayerText: (stageId: number, identifier: string, text: string) => Promise<void>;
}

const defaultPort: LayerTextEditorPort = {
  listStageLayers,
  exportLayerText,
  importLayerText,
};

const conflictMessage =
  "The stage changed after this draft was loaded. Reload the layer text before saving, or copy your edits elsewhere.";

export function createLayerTextEditor(port: LayerTextEditorPort = defaultPort) {
  let layers = $state<LayerInfo[]>([]);
  let selectedId = $state<string | null>(null);
  let text = $state<string>("");
  let loadedText = $state<string>("");
  let stageRevision = $state(0);
  let loadedRevision = $state(0);
  // The revision the current save expects the backend's own usd-stage-changed
  // event to carry; null when no self-save event is awaited. That event is
  // the editor's own import landing, so the guard must spare it.
  let selfSaveRevision = $state<number | null>(null);
  let conflict = $state<string | null>(null);
  let loading = $state(false);
  let saving = $state(false);
  // The inline parse/import error; null when the text is clean.
  let error = $state<string | null>(null);
  // The stage id the displayed layers/draft belong to; -1 = none yet.
  let layersStageId = -1;
  let layersGeneration = 0;
  let textGeneration = 0;

  async function refreshLayers(): Promise<void> {
    const generation = ++layersGeneration;
    const stageId = stageState.activeStageId;
    const stageSwitched = layersStageId !== stageId;
    if (stageSwitched) {
      // Tab switch: the draft belongs to the previous stage's layer, so it
      // is discarded even if the new stage has a layer with the same
      // identifier (the "drafts discarded on switch" ruling).
      selectedId = null;
      text = "";
      loadedText = "";
      selfSaveRevision = null;
      conflict = null;
      error = null;
    }
    try {
      const listed = await port.listStageLayers(stageId);
      if (generation !== layersGeneration || stageId !== stageState.activeStageId) return;
      layers = listed;
      layersStageId = stageId;
      // Selection changes load their layer; same-selection revision handling
      // decides whether a clean draft reloads or a dirty one conflicts.
      if (stageSwitched || selectedId === null || !listed.some((l) => l.identifier === selectedId)) {
        selectedId = listed[0]?.identifier ?? null;
        await loadText();
      }
    } catch {
      if (generation !== layersGeneration || stageId !== stageState.activeStageId) return;
      // No stage open (or it went away): nothing to edit.
      layers = [];
      layersStageId = -1;
      selectedId = null;
      text = "";
      loadedText = "";
      loadedRevision = stageRevision;
      conflict = null;
    }
  }

  async function loadText(): Promise<void> {
    const generation = ++textGeneration;
    const stageId = stageState.activeStageId;
    const identifier = selectedId;
    if (identifier === null) {
      text = "";
      loadedText = "";
      loadedRevision = stageRevision;
      conflict = null;
      return;
    }
    selfSaveRevision = null; // a manual reload supersedes any pending self-save mark
    loading = true;
    error = null;
    const isCurrent = () =>
      generation === textGeneration && stageId === stageState.activeStageId && identifier === selectedId;
    try {
      const exported = await port.exportLayerText(stageId, identifier);
      if (!isCurrent()) return;
      text = exported;
      loadedText = exported;
      loadedRevision = stageRevision;
      conflict = null;
    } catch (e) {
      if (!isCurrent()) return;
      text = "";
      loadedText = "";
      loadedRevision = stageRevision;
      error = typeof e === "string" ? e : String(e);
    } finally {
      if (generation === textGeneration) loading = false;
    }
  }

  async function saveToStage(): Promise<void> {
    if (selectedId === null) return;
    if (
      layerTextStageChangedAction(loadedRevision, stageRevision, text !== loadedText, selfSaveRevision) ===
      "conflict"
    ) {
      conflict = conflictMessage;
      return;
    }
    saving = true;
    error = null;
    conflict = null;
    // Mark the revision the import's own usd-stage-changed event will carry
    // so the guard treats it as self-caused instead of an external change.
    const savedRevision = stageRevision + 1;
    selfSaveRevision = savedRevision;
    const submittedText = text;
    try {
      await port.importLayerText(stageState.activeStageId, selectedId, submittedText);
      loadedText = submittedText;
      loadedRevision = Math.max(savedRevision, stageRevision);
      // The backend emits usd-stage-changed, so the tree/manifest/edit
      // state refresh through their own listeners.
    } catch (e) {
      error = typeof e === "string" ? e : String(e);
      selfSaveRevision = null;
    } finally {
      saving = false;
    }
  }

  async function onStageChanged(): Promise<void> {
    stageRevision += 1;
    // A self-save event's revision matches the mark the save left behind.
    const isSelfSave = selfSaveRevision !== null && selfSaveRevision === stageRevision;
    if (isSelfSave) selfSaveRevision = null;
    await refreshLayers();
    if (isSelfSave) return;
    const selected = selectedId;
    if (selected === null || selected !== selectedId) return;
    const action = layerTextStageChangedAction(
      loadedRevision,
      stageRevision,
      text !== loadedText,
      selfSaveRevision,
    );
    if (action === "reload") await loadText();
    if (action === "conflict") conflict = conflictMessage;
  }

  async function handleStageChanged(payload: { stage_id?: number } | null): Promise<void> {
    if (payload?.stage_id !== stageState.activeStageId) return;
    await onStageChanged();
  }

  return {
    get layers() {
      return layers;
    },
    get selectedId() {
      return selectedId;
    },
    set selectedId(value: string | null) {
      selectedId = value;
    },
    get text() {
      return text;
    },
    set text(value: string) {
      text = value;
    },
    get loadedText() {
      return loadedText;
    },
    get loadedRevision() {
      return loadedRevision;
    },
    get stageRevision() {
      return stageRevision;
    },
    get conflict() {
      return conflict;
    },
    get loading() {
      return loading;
    },
    get saving() {
      return saving;
    },
    get error() {
      return error;
    },
    get draftDirty() {
      return selectedId !== null && text !== loadedText;
    },
    refreshLayers,
    loadText,
    saveToStage,
    handleStageChanged,
  };
}
