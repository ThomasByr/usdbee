<script lang="ts">
  import Icon from "./icons/Icon.svelte";
  import { playbackState, setMasterVolume, setMuted } from "#lib/state/playbackState.svelte.js";
  import { getAudioManager } from "#lib/render/sceneIntegration.js";

  const HIDE_DELAY_MS = 200;
  const LOW_THRESHOLD = 40;
  const MID_THRESHOLD = 75;

  let revealed = $state(false);
  let hideTimer: ReturnType<typeof setTimeout> | undefined;

  const icon = $derived(
    playbackState.muted || playbackState.masterVolume === 0
      ? "volumeMuted"
      : playbackState.masterVolume < LOW_THRESHOLD
        ? "volumeLow"
        : playbackState.masterVolume < MID_THRESHOLD
          ? "volumeMid"
          : "volumeHigh",
  );
  const muteLabel = $derived(playbackState.muted ? "Unmute" : "Mute");

  function show(): void {
    clearTimeout(hideTimer);
    revealed = true;
  }

  // Grace delay: the pointer crossing the gap to the slider must not hide it.
  function hideSoon(): void {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => (revealed = false), HIDE_DELAY_MS);
  }

  function toggleMute(): void {
    const muted = !playbackState.muted;
    setMuted(muted);
    getAudioManager()?.setMuted(muted);
  }

  function onVolumeInput(event: Event): void {
    const volume = Number((event.currentTarget as HTMLInputElement).value);
    setMasterVolume(volume);
    getAudioManager()?.setMasterVolume(volume / 100);
  }

  // Restores the master volume only; the muted flag is a separate control.
  function resetVolume(): void {
    setMasterVolume(100);
    getAudioManager()?.setMasterVolume(1);
  }

  $effect(() => () => clearTimeout(hideTimer));
</script>

<div class="volume-control" role="group" aria-label="Volume" onmouseenter={show} onmouseleave={hideSoon}>
  <button type="button" class="volume-btn" aria-label={muteLabel} title={muteLabel} onclick={toggleMute}>
    <Icon name={icon} size={14} />
  </button>
  <div class="volume-controls" class:revealed>
    <input
      type="range"
      class="slider volume-slider"
      aria-label="Master volume"
      min="0"
      max="100"
      step="1"
      value={playbackState.masterVolume}
      oninput={onVolumeInput}
    />
    <button
      type="button"
      class="volume-reset"
      title="Reset to defaults"
      aria-label="Reset volume to default"
      onclick={resetVolume}
    >
      <Icon name="reset" size={12} />
    </button>
  </div>
</div>

<style>
  .volume-control {
    position: absolute;
    right: 20px;
    bottom: 20px;
    z-index: 10;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px;
    background: var(--overlay-strong);
    border: 1px solid var(--border);
    border-radius: 8px;
    backdrop-filter: blur(4px);
  }

  .volume-btn,
  .volume-reset {
    display: flex;
    align-items: center;
    justify-content: center;
    background: none;
    border: none;
    margin: 0;
    padding: 0;
    color: var(--overlay-text);
    cursor: pointer;
  }

  .volume-btn {
    width: 1.5rem;
    height: 1.5rem;
  }

  .volume-reset {
    padding: 2px;
    color: var(--overlay-text);
    opacity: 0.75;
  }

  .volume-reset:hover {
    opacity: 1;
  }

  .volume-controls {
    display: none;
    align-items: center;
    gap: 4px;
  }

  .volume-controls.revealed,
  .volume-control:focus-within .volume-controls {
    display: flex;
    animation: fade-in 120ms ease;
  }

  @keyframes fade-in {
    from {
      opacity: 0;
    }
    to {
      opacity: 1;
    }
  }

  .volume-slider {
    width: 80px;
    accent-color: var(--overlay-accent);
  }
</style>
