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

  function toggleMute(event: MouseEvent): void {
    // A mouse click must not leave focus on the icon: Space is the
    // viewport's camera-up key, and a focused button would double-act
    // (detail 0 = keyboard activation, which keeps focus).
    if (event.detail > 0) (event.currentTarget as HTMLButtonElement).blur();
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
  // Mouse clicks blur (same Space-stealing rationale as the mute button).
  function resetVolume(event: MouseEvent): void {
    if (event.detail > 0) (event.currentTarget as HTMLButtonElement).blur();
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
    /* Anchored inside .timeline-row (the positioned wrapper): 8px right of
       the bar's edge, vertically centered on it; the reveal grows RIGHTWARD
       (familiar icon-then-slider) so the icon never moves under the cursor.
       shortcut: the revealed chip can clip the viewport's right edge below
       ~710px width; re-anchor or cap the slider if that ever matters. */
    position: absolute;
    left: calc(100% + 8px);
    top: 50%;
    transform: translateY(-50%);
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

  /* :has(:focus-visible), not :focus-within: a mouse CLICK on the mute
     button focuses it without :focus-visible, so the slider hides on mouse
     leave as expected; only keyboard Tab/Enter focus keeps it revealed. */
  .volume-controls.revealed,
  .volume-control:has(:focus-visible) .volume-controls {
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
