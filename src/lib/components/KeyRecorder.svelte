<script lang="ts">
  import { formatKeyName } from "#lib/utils/format.js";
  import { stepKeyCapture, type KeyCaptureStep } from "#lib/utils/keyRecorder.js";

  let {
    binding = $bindable(),
    onchange = () => {},
  }: { binding: string; onchange?: (binding: string) => void } = $props();

  let recording = $state(false);
  let root = $state<HTMLDivElement | null>(null);
  // Modifier held since the last non-modifier key: it records as a lone
  // binding only if it is released before a chord key arrives.
  let pending: string | null = null;

  function applyCapture(next: KeyCaptureStep) {
    recording = next.state.recording;
    pending = next.state.pending;
    if (next.binding !== null) {
      binding = next.binding;
      onchange(next.binding);
    }
  }

  $effect(() => {
    if (!recording) return;
    pending = null;

    function onKeydown(e: KeyboardEvent) {
      e.preventDefault();
      e.stopPropagation();
      applyCapture(stepKeyCapture({ recording, pending }, e));
    }

    function onKeyup(e: KeyboardEvent) {
      applyCapture(stepKeyCapture({ recording, pending }, e));
    }

    function onMousedown(e: MouseEvent) {
      if (!root?.contains(e.target as Node)) recording = false;
    }

    window.addEventListener("keydown", onKeydown, true);
    window.addEventListener("keyup", onKeyup, true);
    window.addEventListener("mousedown", onMousedown, true);
    return () => {
      window.removeEventListener("keydown", onKeydown, true);
      window.removeEventListener("keyup", onKeyup, true);
      window.removeEventListener("mousedown", onMousedown, true);
    };
  });
</script>

<div class="key-recorder" bind:this={root}>
  <button
    class="keybtn"
    class:recording
    title="Click, then press the keys for this action"
    onclick={() => (recording = !recording)}
  >
    {recording ? "Press keys…" : formatKeyName(binding)}
  </button>
  {#if recording}
    <div class="key-recorder-popup">Esc or click away to cancel</div>
  {/if}
</div>

<style>
  .key-recorder {
    position: relative;
  }

  .keybtn.recording {
    border-color: var(--accent);
    color: var(--text-bright);
  }

  .key-recorder-popup {
    position: absolute;
    right: 0;
    top: calc(100% + 4px);
    z-index: 10;
    white-space: nowrap;
    font-size: 11px;
    color: var(--text-dim);
    background: var(--bg-sunken);
    border: 1px solid var(--border-strong);
    border-radius: 4px;
    padding: 4px 6px;
  }
</style>
