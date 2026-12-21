<script lang="ts">
  import { themeState, setThemePreference, type ThemePreference } from "#lib/state/themeState.svelte.js";
  import { playbackState, setTimelineUnits, type TimelineUnits } from "#lib/state/playbackState.svelte.js";
  import { recentFiles } from "#lib/state/recentFiles.svelte.js";
  import { tabsState } from "#lib/state/tabsState.svelte.js";
  import { openContainingFolder } from "#lib/utils/reveal.js";
  import { loadOrchestrator } from "#lib/state/loadOrchestrator.svelte.js";
  import {
    controlsState,
    resetControls,
    resetKeybindings,
    saveKeybindings,
  } from "#lib/state/controlsState.svelte.js";
  import Icon from "#lib/components/icons/Icon.svelte";
  import KeyRecorder from "#lib/components/KeyRecorder.svelte";
  import SliderField from "#lib/components/SliderField.svelte";
  import Modal from "#lib/components/Modal.svelte";
  import { onMount, tick } from "svelte";
  import { relaunch } from "@tauri-apps/plugin-process";
  import { gpuState, loadGpuStatus, setGpuMode, type GpuMode } from "#lib/state/gpuState.svelte.js";

  // Display names for the binding keys; the keys themselves stay camelCase.
  const KEY_LABELS: Record<string, string> = {
    playPause: "Play / Pause",
    nextFrame: "Next Frame",
    previousFrame: "Previous Frame",
    forward: "Move Forward",
    backward: "Move Backward",
    left: "Strafe Left",
    right: "Strafe Right",
    turnLeft: "Turn Left",
    turnRight: "Turn Right",
    up: "Move Up",
    down: "Move Down",
    gizmoTranslate: "Switch to Gizmo Translate",
    gizmoRotate: "Switch to Gizmo Rotate",
    gizmoScale: "Switch to Gizmo Scale",
    cycleCamera: "Cycle Through Cameras",
    commandPalette: "Open the Command Palette",
    nextTab: "Next Tab",
    previousTab: "Previous Tab",
    closeTab: "Close Tab",
    swapTabNext: "Swap With Next Tab",
    swapTabPrevious: "Swap With Previous Tab",
  };

  // These keys stay bound on any scene but only move something when the stage
  // has animation data, so the rows say so instead of looking broken.
  const ANIMATION_ONLY_ACTIONS = new Set(["playPause", "nextFrame", "previousFrame"]);

  let {
    hasAnimation = false,
    showWireframe = $bindable(),
    showGrid = $bindable(),
    showBoundingBox = $bindable(),
    moveSpeedFactor = $bindable(),
    rotSpeedFactor = $bindable(),
    invertMouseX = $bindable(),
    invertMouseY = $bindable(),
    mouseButtonLeft = $bindable(),
    mouseButtonMiddle = $bindable(),
    mouseButtonRight = $bindable(),
    keybindings = $bindable(),
    activeCameraIndex = $bindable(),
    omniverseUrl = $bindable(),
    usdCameras,
    triangleCount,
    saveControlPreferences,
    keysPressed,
    updateOmniverseUrl,
    usingGpu = "",
  } = $props<any>();

  onMount(() => {
    void loadGpuStatus();
  });

  let gpuError = $state<string | null>(null);
  let showRestartModal = $state(false);
  let relaunchError = $state<string | null>(null);
  let gpuMenuOpen = $state(false);
  let gpuRoot = $state<HTMLElement | null>(null);
  let gpuTriggerEl = $state<HTMLButtonElement | null>(null);
  let gpuOptionEls = $state<HTMLButtonElement[]>([]);

  const gpuOptions = $derived.by(() => {
    const report = gpuState.report;
    if (report === null) return [];
    return [
      { value: "auto" as GpuMode, name: "Automatic (Windows default)", detail: null },
      {
        value: "high" as GpuMode,
        name: "High performance",
        detail: report.high_name ?? "dedicated GPU",
      },
      {
        value: "low" as GpuMode,
        name: "Power saving",
        detail: report.low_name ?? "integrated GPU",
      },
    ];
  });

  const selectedGpu = $derived(gpuOptions.find((o) => o.value === gpuState.storedMode) ?? gpuOptions[0]);

  async function chooseGpuMode(mode: GpuMode) {
    gpuMenuOpen = false;
    gpuError = null;
    const error = await setGpuMode(mode);
    if (error !== null) {
      gpuError = error;
      return;
    }
    if (gpuState.pendingRestart) showRestartModal = true;
  }

  async function onGpuTriggerKeydown(event: KeyboardEvent) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    gpuMenuOpen = true;
    await tick();
    gpuOptionEls[event.key === "ArrowDown" ? 0 : gpuOptions.length - 1]?.focus();
  }

  function onGpuMenuKeydown(event: KeyboardEvent) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const step = event.key === "ArrowDown" ? 1 : -1;
    const current = gpuOptionEls.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      current < 0
        ? step > 0
          ? 0
          : gpuOptions.length - 1
        : (current + step + gpuOptions.length) % gpuOptions.length;
    gpuOptionEls[next]?.focus();
  }

  $effect(() => {
    if (!gpuMenuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (gpuRoot?.contains(event.target as Node)) return;
      gpuMenuOpen = false;
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      gpuMenuOpen = false;
      gpuTriggerEl?.focus();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  });

  async function restartNow() {
    relaunchError = null;
    try {
      await relaunch();
    } catch (e) {
      relaunchError = e instanceof Error ? e.message : String(e);
    }
  }
</script>

<div class="settings-panel">
  <div class="settings-group">
    <h3>Appearance</h3>
    <label style="display: flex; align-items: center; justify-content: space-between; font-size: 13px;">
      Theme
      <select
        class="dropdown"
        style="width: auto"
        value={themeState.preference}
        onchange={(e) => setThemePreference(e.currentTarget.value as ThemePreference)}
      >
        <option value="system">System</option>
        <option value="dark">Dark</option>
        <option value="light">Light</option>
      </select>
    </label>
    <div class="theme-hint">
      Currently {themeState.resolved === "light" ? "Light" : "Dark"}
      <Icon name={themeState.resolved === "light" ? "sun" : "moon"} />
    </div>
  </div>

  <div class="settings-group">
    <h3>GPU</h3>
    <div class="theme-hint">Using GPU: {usingGpu || "Unknown"}</div>
    {#if gpuState.report === null}
      <div class="theme-hint">GPU status unavailable.</div>
    {:else if !gpuState.report.supported}
      <div class="theme-hint">GPU selection is available on Windows only.</div>
    {:else if !gpuState.report.switchable}
      <div class="theme-hint">This system has a single GPU.</div>
    {:else}
      <div class="gpu-picker" bind:this={gpuRoot}>
        <span id="gpu-picker-label" class="gpu-label">Use GPU</span>
        <button
          type="button"
          class="dropdown gpu-trigger"
          bind:this={gpuTriggerEl}
          aria-haspopup="listbox"
          aria-expanded={gpuMenuOpen}
          aria-labelledby="gpu-picker-label"
          onclick={() => (gpuMenuOpen = !gpuMenuOpen)}
          onkeydown={onGpuTriggerKeydown}
        >
          <span class="gpu-text">
            <span class="gpu-name">{selectedGpu.name}</span>
            {#if selectedGpu.detail}
              <span class="gpu-detail">{selectedGpu.detail}</span>
            {/if}
          </span>
          <span class="gpu-caret" aria-hidden="true">▾</span>
        </button>
        {#if gpuMenuOpen}
          <div
            class="gpu-menu"
            role="listbox"
            tabindex="-1"
            aria-labelledby="gpu-picker-label"
            onkeydown={onGpuMenuKeydown}
          >
            {#each gpuOptions as option, i (option.value)}
              <button
                type="button"
                role="option"
                class="gpu-option"
                class:selected={option.value === gpuState.storedMode}
                aria-selected={option.value === gpuState.storedMode}
                data-gpu-mode={option.value}
                bind:this={gpuOptionEls[i]}
                onclick={() => void chooseGpuMode(option.value)}
              >
                <span class="gpu-name">{option.name}</span>
                {#if option.detail}
                  <span class="gpu-detail">{option.detail}</span>
                {/if}
              </button>
            {/each}
          </div>
        {/if}
      </div>
    {/if}
    {#if gpuState.pendingRestart}
      <div class="theme-hint">Restart usdbee to apply.</div>
    {/if}
    {#if gpuError !== null}
      <div class="theme-hint" role="alert" style="color: var(--warning)">{gpuError}</div>
    {/if}
  </div>

  <div class="settings-group">
    <h3>Playback</h3>
    <label style="display: flex; align-items: center; justify-content: space-between; font-size: 13px;">
      Timeline Units
      <select
        class="dropdown"
        style="width: auto"
        value={playbackState.timelineUnits}
        onchange={(e) => setTimelineUnits(e.currentTarget.value as TimelineUnits)}
      >
        <option value="frames-seconds">Frames + Seconds</option>
        <option value="frames">Frames</option>
        <option value="seconds">Seconds</option>
      </select>
    </label>
    <div class="theme-hint">How the viewport timeline labels the playhead.</div>
  </div>

  <div class="settings-group">
    <h3>Viewport Overlays</h3>
    <label><input type="checkbox" bind:checked={showWireframe} /> Wireframe Mode</label>
    <label><input type="checkbox" bind:checked={showGrid} /> Show Ground Grid</label>
    <label><input type="checkbox" bind:checked={showBoundingBox} /> Show Bounding Box</label>
  </div>

  <div class="settings-group">
    <div style="display: flex; align-items: center; justify-content: space-between;">
      <h3>Keybindings & Control</h3>
      <button class="reset-btn" onclick={resetControls} title="Restore mouse and speed defaults">
        Reset controls
      </button>
    </div>
    <SliderField
      caption="Movement Speed"
      bind:value={moveSpeedFactor}
      min={0.1}
      max={10}
      step={0.1}
      defaultValue={1.0}
      valueText={`x${moveSpeedFactor.toFixed(1)}`}
      oncommit={saveControlPreferences}
    />
    <SliderField
      caption="Rotation Speed"
      bind:value={rotSpeedFactor}
      min={0.1}
      max={10}
      step={0.1}
      defaultValue={1.0}
      valueText={`x${rotSpeedFactor.toFixed(1)}`}
      oncommit={saveControlPreferences}
    />
    <label style="margin-bottom: 4px;">
      <input type="checkbox" bind:checked={invertMouseX} onchange={saveControlPreferences} /> Invert Mouse X
    </label>
    <label style="margin-bottom: 8px;">
      <input type="checkbox" bind:checked={invertMouseY} onchange={saveControlPreferences} /> Invert Mouse Y
    </label>

    <div style="font-size: 11px; color: var(--text-dim); text-transform: uppercase; margin: 8px 0 4px 0;">
      Mouse Actions
    </div>
    <label style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
      Left Button
      <select
        class="dropdown"
        style="width: auto; padding: 2px"
        bind:value={mouseButtonLeft}
        onchange={saveControlPreferences}
      >
        <option value="rotate">Rotate</option>
        <option value="pan">Pan</option>
        <option value="zoom">Zoom</option>
      </select>
    </label>
    <label style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
      Middle Button
      <select
        class="dropdown"
        style="width: auto; padding: 2px"
        bind:value={mouseButtonMiddle}
        onchange={saveControlPreferences}
      >
        <option value="rotate">Rotate</option>
        <option value="pan">Pan</option>
        <option value="zoom">Zoom</option>
      </select>
    </label>
    <label style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
      Right Button
      <select
        class="dropdown"
        style="width: auto; padding: 2px"
        bind:value={mouseButtonRight}
        onchange={saveControlPreferences}
      >
        <option value="rotate">Rotate</option>
        <option value="pan">Pan</option>
        <option value="zoom">Zoom</option>
      </select>
    </label>

    <div style="font-size: 11px; color: var(--text-dim); text-transform: uppercase; margin: 8px 0 4px 0;">
      Command Palette
    </div>
    <label style="margin-bottom: 8px;">
      <input
        type="checkbox"
        bind:checked={controlsState.paletteTabExecutes}
        onchange={saveControlPreferences}
      /> Tab executes highlighted command
    </label>

    <div style="display: flex; align-items: center; justify-content: space-between; margin: 8px 0 4px 0;">
      <span style="font-size: 11px; color: var(--text-dim); text-transform: uppercase;">Keyboard</span>
      <button class="reset-btn" onclick={resetKeybindings} title="Restore default shortcuts">
        Reset keyboard
      </button>
    </div>
    {#each Object.keys(keybindings) as action}
      <div
        data-action={action}
        style="display: flex; align-items: center; justify-content: space-between; font-size: 13px; margin-bottom: 4px;"
      >
        <div style="display: flex; align-items: center; gap: 6px; min-width: 0;">
          <span>{KEY_LABELS[action] ?? action}</span>
          {#if !hasAnimation && ANIMATION_ONLY_ACTIONS.has(action)}
            <span class="needs-anim">needs animation</span>
          {/if}
        </div>
        <KeyRecorder bind:binding={keybindings[action]} onchange={saveKeybindings} />
      </div>
    {/each}
  </div>

  <div class="settings-group">
    <h3>Environment</h3>
    <div style="font-size: 13px; margin-top: 12px; margin-bottom: 6px;">
      <span>Omniverse Nucleus URL</span>
    </div>
    <div style="display: flex; gap: 8px;">
      <input
        type="text"
        bind:value={omniverseUrl}
        onchange={updateOmniverseUrl}
        style="flex: 1; padding: 4px; background: var(--bg-sunken); color: var(--text-bright); border: 1px solid var(--border-strong); border-radius: 4px;"
        placeholder="http://localhost:34080"
      />
    </div>
  </div>

  <div class="settings-group" id="recent-files">
    <h3>Recent Files</h3>
    {#if recentFiles.entries.length === 0}
      <p style="font-size: 12px; color: var(--text-dim);">No recent files yet.</p>
    {:else}
      <div class="recent-list">
        {#each recentFiles.entries as entry (entry.path)}
          <div class="recent-item" title={entry.path}>
            <span class="recent-name">{entry.name}</span>
            <span class="recent-actions">
              <button
                class="reset-btn"
                title="Open {entry.path}"
                onclick={() => void tabsState.openTab(entry.path)}>Open</button
              >
              <button
                class="reset-btn"
                title="Open containing folder"
                onclick={() => void openContainingFolder(entry.path, loadOrchestrator.openErrorModal)}
                >Folder</button
              >
              <button
                class="reset-btn"
                title="Remove from recent files"
                onclick={() => recentFiles.remove(entry.path)}>✕</button
              >
            </span>
          </div>
        {/each}
      </div>
      <button class="reset-btn" onclick={() => recentFiles.clear()}>Clear all</button>
    {/if}
  </div>

  <div class="settings-group">
    <h3>Scene Information</h3>
    <p>Triangles: {triangleCount.toLocaleString()}</p>
  </div>

  {#if usdCameras.length > 0}
    <div class="settings-group">
      <h3>Camera Controls</h3>
      <label>
        Active Camera
        <select bind:value={activeCameraIndex} class="dropdown">
          <option value={-1}>Orbit Controller (Free)</option>
          {#each usdCameras as cam, i}
            <option value={i}>Authored: {cam.name || `Camera ${i + 1}`}</option>
          {/each}
        </select>
      </label>
    </div>
  {/if}
</div>

{#if showRestartModal}
  <Modal title="Restart Required" onClose={() => (showRestartModal = false)}>
    <p>The new GPU setting takes effect after usdbee restarts.</p>
    <p>Restart now to apply it, or choose Restart Later to save any unsaved work first.</p>
    {#if relaunchError !== null}
      <p role="alert" style="color: var(--warning)">{relaunchError}</p>
    {/if}
    <div style="display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px;">
      <button class="reset-btn" onclick={() => (showRestartModal = false)}>Restart Later</button>
      <button class="reset-btn" onclick={() => void restartNow()}>Restart Now</button>
    </div>
  </Modal>
{/if}

<style>
  .theme-hint {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    color: var(--text-dim);
  }

  .needs-anim {
    font-size: 9px;
    padding: 1px 5px;
    border-radius: 3px;
    background: var(--control-bg);
    color: var(--text-dim);
    white-space: nowrap;
  }

  .recent-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-bottom: 8px;
  }

  .recent-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 13px;
    min-width: 0;
  }

  .recent-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .recent-actions {
    display: flex;
    gap: 4px;
    flex-shrink: 0;
  }

  .gpu-picker {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }

  .gpu-label {
    font-size: 13px;
  }

  .gpu-trigger {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 8px;
    width: 100%;
    text-align: left;
    font: inherit;
    cursor: pointer;
  }

  .gpu-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .gpu-name,
  .gpu-detail {
    white-space: normal;
    overflow-wrap: anywhere;
  }

  .gpu-name {
    font-size: 13px;
  }

  .gpu-detail {
    font-size: 11px;
    color: var(--text-dim);
  }

  .gpu-caret {
    flex: none;
    font-size: 10px;
    color: var(--text-dim);
  }

  .gpu-menu {
    position: absolute;
    top: calc(100% + 4px);
    left: 0;
    right: 0;
    z-index: 50;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 4px;
    max-height: 240px;
    overflow-y: auto;
    background: var(--panel);
    border: 1px solid var(--border-strong);
    border-radius: 4px;
    box-shadow: 0 4px 12px var(--shadow);
  }

  .gpu-option {
    display: flex;
    flex-direction: column;
    gap: 2px;
    width: 100%;
    padding: 6px 8px;
    border: none;
    border-radius: 3px;
    background: transparent;
    color: var(--text);
    font: inherit;
    text-align: left;
    white-space: normal;
    overflow-wrap: anywhere;
    cursor: pointer;
  }

  .gpu-option:hover,
  .gpu-option:focus-visible {
    background: var(--control-bg-active);
  }

  .gpu-option.selected {
    background: var(--control-bg-hover);
  }
</style>
