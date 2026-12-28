<script lang="ts">
  import { onUsdStageChanged } from "#lib/platform/events.js";
  import { layerDisplayName } from "#lib/stage/layerText.js";
  import { layerTextState } from "#lib/state/layerTextState.svelte.js";
  import { createLayerTextEditor } from "#lib/state/layerTextEditor.svelte.js";
  import Dropdown from "#lib/components/Dropdown.svelte";

  const editor = createLayerTextEditor();

  $effect(() => {
    layerTextState.draftDirty = editor.draftDirty;
  });

  $effect(() => {
    void editor.refreshLayers();
    const unlisten = onUsdStageChanged((event) => {
      void editor.handleStageChanged(event.payload as { stage_id?: number } | null);
    });
    return () => {
      layerTextState.draftDirty = false;
      void unlisten.then((stop) => stop());
    };
  });
</script>

<div class="layer-editor">
  <div class="editor-header">
    <Dropdown
      value={editor.selectedId ?? ""}
      options={editor.layers.length === 0
        ? [{ value: "", label: "no stage open" }]
        : editor.layers.map((l) => ({ value: l.identifier, label: layerDisplayName(l) }))}
      onchange={(v) => {
        editor.selectedId = v === "" ? null : String(v);
        void editor.loadText();
      }}
      disabled={editor.layers.length === 0}
      ariaLabel="Layer to edit"
      style="flex: 1 1 auto"
    />
    <button
      class="save-btn"
      disabled={editor.saving || editor.loading || editor.selectedId === null}
      onclick={() => void editor.saveToStage()}
    >
      {editor.saving ? "Saving…" : "Save to stage"}
    </button>
  </div>

  <textarea
    class="usda-text"
    spellcheck="false"
    placeholder={editor.selectedId === null ? "Open a USD file to edit its layers" : "usda text"}
    bind:value={editor.text}
    disabled={editor.saving || editor.loading || editor.selectedId === null}
  ></textarea>

  {#if editor.conflict}
    <div class="error-text" role="alert">
      {editor.conflict}
      <button onclick={() => void editor.loadText()}>Reload latest stage text</button>
    </div>
  {/if}
  {#if editor.error}
    <div class="error-text" role="alert">{editor.error}</div>
  {/if}
</div>

<style>
  .layer-editor {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 240px;
    gap: 8px;
  }

  .editor-header {
    display: flex;
    gap: 8px;
    align-items: center;
  }

  .save-btn {
    padding: 4px 10px;
    font-size: 12px;
  }

  .usda-text {
    flex: 1 1 auto;
    min-height: 180px;
    resize: vertical;
    font-family: monospace;
    font-size: 12px;
    line-height: 1.4;
    padding: 8px;
    background: var(--bg);
    color: inherit;
    border: 1px solid var(--border-strong);
    border-radius: 4px;
    white-space: pre;
    overflow: auto;
  }

  .error-text {
    color: var(--danger-edit);
    font-size: 12px;
    white-space: pre-wrap;
    max-height: 120px;
    overflow: auto;
  }
</style>
