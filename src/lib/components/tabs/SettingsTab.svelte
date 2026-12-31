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
  import ConfirmModal from "#lib/components/ConfirmModal.svelte";
  import Modal from "#lib/components/Modal.svelte";
  import Dropdown from "#lib/components/Dropdown.svelte";
  import { onMount } from "svelte";
  import { DEV_RESTART_COMMAND, isDevRuntime, restartApp } from "#lib/utils/appRestart.js";
  import { gpuState, loadGpuStatus, setGpuMode, type GpuMode } from "#lib/state/gpuState.svelte.js";
  import type { SelectionModifier } from "#lib/render/viewportPicking.js";
  import { gizmoPolicy, saveCurrentGizmoSettings } from "#lib/render/gizmoCommit.svelte.js";
  import { DEFAULT_GIZMO_SETTINGS } from "#lib/render/gizmoSettings.js";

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
    gizmoToggleSpace: "Switch to Gizmo World/Local Space",
    focusGizmo: "Focus Camera on Gizmo",
    selectStage: "Select Whole Stage",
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

  const MOUSE_ACTION_OPTIONS = [
    { value: "rotate", label: "Rotate" },
    { value: "pan", label: "Pan" },
    { value: "zoom", label: "Zoom" },
  ];

  const SELECTION_MODIFIER_OPTIONS = [
    { value: "mod", label: "Ctrl/Cmd (Mod)" },
    { value: "alt", label: "Alt" },
  ];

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
  const devRuntime = isDevRuntime();
  let showRestartModal = $state(false);
  let relaunchError = $state<string | null>(null);
  const gpuOptions: { value: GpuMode; label: string; detail?: string }[] = $derived.by(() => {
    const report = gpuState.report;
    if (report === null) return [];
    return [
      { value: "auto", label: "Automatic (Windows default)" },
      {
        value: "high",
        label: "High performance",
        detail: report.high_name ?? "dedicated GPU",
      },
      {
        value: "low",
        label: "Power saving",
        detail: report.low_name ?? "integrated GPU",
      },
    ];
  });

  async function chooseGpuMode(mode: GpuMode) {
    gpuError = null;
    const error = await setGpuMode(mode);
    if (error !== null) {
      gpuError = error;
      return;
    }
    if (gpuState.pendingRestart) showRestartModal = true;
  }

  async function restartNow() {
    relaunchError = null;
    try {
      await restartApp();
    } catch (e) {
      relaunchError = e instanceof Error ? e.message : String(e);
    }
  }
</script>

<div class="settings-panel">
  <div class="settings-group">
    <h3>Appearance</h3>
    <div style="display: flex; align-items: center; justify-content: space-between; font-size: 13px;">
      Theme
      <Dropdown
        value={themeState.preference}
        options={[
          { value: "system", label: "System" },
          { value: "dark", label: "Dark" },
          { value: "light", label: "Light" },
        ]}
        onchange={(v) => setThemePreference(v as ThemePreference)}
        ariaLabel="Theme"
        style="width: auto"
      />
    </div>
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
      <div class="gpu-picker">
        <span id="gpu-picker-label" class="gpu-label">Use GPU</span>
        <Dropdown
          value={gpuState.storedMode ?? "auto"}
          options={gpuOptions}
          onchange={(v) => void chooseGpuMode(v as GpuMode)}
          ariaLabel="Use GPU"
        />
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
    <div style="display: flex; align-items: center; justify-content: space-between; font-size: 13px;">
      Timeline Units
      <Dropdown
        value={playbackState.timelineUnits}
        options={[
          { value: "frames-seconds", label: "Frames + Seconds" },
          { value: "frames", label: "Frames" },
          { value: "seconds", label: "Seconds" },
        ]}
        onchange={(v) => setTimelineUnits(v as TimelineUnits)}
        ariaLabel="Timeline Units"
        style="width: auto"
      />
    </div>
    <div class="theme-hint">How the viewport timeline labels the playhead.</div>
  </div>

  <div class="settings-group">
    <h3>Viewport Overlays</h3>
    <label><input type="checkbox" bind:checked={showWireframe} /> Wireframe Mode</label>
    <label><input type="checkbox" bind:checked={showGrid} /> Show Ground Grid</label>
    <label><input type="checkbox" bind:checked={showBoundingBox} /> Show Bounding Box</label>
  </div>

  <div class="settings-group" data-testid="gizmo-snap-sliders">
    <h3>Gizmo Snap</h3>
    <SliderField
      caption="Snap move"
      bind:value={gizmoPolicy.translateSnap}
      min={2}
      max={100}
      step={1}
      defaultValue={DEFAULT_GIZMO_SETTINGS.translateSnap}
      valueText={`${Math.round(gizmoPolicy.translateSnap)} px`}
      oncommit={saveCurrentGizmoSettings}
    />
    <SliderField
      caption="Snap rotate"
      bind:value={gizmoPolicy.rotateSnapDeg}
      min={1}
      max={90}
      step={1}
      defaultValue={DEFAULT_GIZMO_SETTINGS.rotateSnapDeg}
      valueText={`${Math.round(gizmoPolicy.rotateSnapDeg)}°`}
      oncommit={saveCurrentGizmoSettings}
    />
    <SliderField
      caption="Snap scale"
      bind:value={gizmoPolicy.scaleSnap}
      min={1}
      max={50}
      step={1}
      defaultValue={DEFAULT_GIZMO_SETTINGS.scaleSnap}
      encode={(v: number) => Math.round(v * 100)}
      decode={(p: number) => Number((p / 100).toFixed(4))}
      valueText={`${Math.round(gizmoPolicy.scaleSnap * 100)}%`}
      oncommit={saveCurrentGizmoSettings}
    />
    <div class="theme-hint">
      Used when Snap is on (Hierarchy top bar): move steps in screen pixels, rotate steps in degrees, scale
      steps as percent of start scale.
    </div>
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
    <div
      style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px; font-size: 13px;"
    >
      Left Button
      <Dropdown
        compact
        value={mouseButtonLeft}
        options={MOUSE_ACTION_OPTIONS}
        onchange={(v) => {
          mouseButtonLeft = v as typeof mouseButtonLeft;
          saveControlPreferences();
        }}
        ariaLabel="Left Button"
        style="width: auto"
      />
    </div>
    <div
      style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px; font-size: 13px;"
    >
      Middle Button
      <Dropdown
        compact
        value={mouseButtonMiddle}
        options={MOUSE_ACTION_OPTIONS}
        onchange={(v) => {
          mouseButtonMiddle = v as typeof mouseButtonMiddle;
          saveControlPreferences();
        }}
        ariaLabel="Middle Button"
        style="width: auto"
      />
    </div>
    <div
      style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px; font-size: 13px;"
    >
      Right Button
      <Dropdown
        compact
        value={mouseButtonRight}
        options={MOUSE_ACTION_OPTIONS}
        onchange={(v) => {
          mouseButtonRight = v as typeof mouseButtonRight;
          saveControlPreferences();
        }}
        ariaLabel="Right Button"
        style="width: auto"
      />
    </div>
    <div
      data-testid="selection-modifier"
      title="Hold to preview and click-select prims in the viewport. Shift is reserved for camera movement."
      style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px; font-size: 13px;"
    >
      <span>Viewport Selection</span>
      <Dropdown
        compact
        value={controlsState.selectionModifier}
        options={SELECTION_MODIFIER_OPTIONS}
        onchange={(v) => {
          controlsState.selectionModifier = v as SelectionModifier;
          saveControlPreferences();
        }}
        ariaLabel="Viewport Selection"
        style="width: auto"
      />
    </div>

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
      <div style="display: flex; flex-direction: column; gap: 4px; font-size: 13px;">
        <span>Active Camera</span>
        <Dropdown
          value={activeCameraIndex}
          options={[
            { value: -1, label: "Orbit Controller (Free)" },
            ...usdCameras.map((cam: { name?: string | null }, i: number) => ({
              value: i,
              label: `Authored: ${cam.name || `Camera ${i + 1}`}`,
            })),
          ]}
          onchange={(v) => (activeCameraIndex = v as number)}
          ariaLabel="Active Camera"
        />
      </div>
    </div>
  {/if}
</div>

{#if showRestartModal}
  {#if devRuntime}
    {#snippet devActions()}<button class="reset-btn" onclick={() => (showRestartModal = false)}>OK</button
      >{/snippet}
    <Modal title="Restart Required" onClose={() => (showRestartModal = false)} actions={devActions}>
      <p>The new GPU setting takes effect after usdbee restarts.</p>
      <p>Development mode: self-restart stops the Vite dev server.</p>
      <p>
        <strong
          >Close usdbee and rerun <code class="dev-command">{DEV_RESTART_COMMAND}</code> to apply the change.</strong
        >
      </p>
    </Modal>
  {:else}
    <ConfirmModal
      title="Restart Required"
      cancelLabel="Restart Later"
      confirmLabel="Restart Now"
      onCancel={() => (showRestartModal = false)}
      onConfirm={() => void restartNow()}
    >
      <p>The new GPU setting takes effect after usdbee restarts.</p>
      <p>Restart now to apply it, or choose Restart Later to save any unsaved work first.</p>
      {#if relaunchError !== null}
        <p role="alert" style="color: var(--warning)">{relaunchError}</p>
      {/if}
    </ConfirmModal>
  {/if}
{/if}

<style>
  .dev-command {
    font-family: var(--font-mono);
    font-size: 12px;
    padding: 1px 4px;
    border-radius: var(--radius-sm);
    background: var(--control-bg);
    color: var(--text-bright);
  }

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
</style>
