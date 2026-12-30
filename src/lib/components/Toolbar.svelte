<script lang="ts">
  import { editState } from "#lib/state/editState.svelte.js";
  import { tabsState } from "#lib/state/tabsState.svelte.js";
  import { variantModalState } from "#lib/state/variantModalState.svelte.js";
  import type { RendererKit } from "#lib/three/RendererKit.svelte.js";
  import type { GizmoMode, TransformWriteTiming } from "#lib/render/xformOps.js";
  import { formatCompactCount } from "#lib/compactCount.js";
  import { stageState } from "#lib/stage/stageState.svelte.js";
  import {
    clearGizmoError,
    clearGizmoTransformOverride,
    gizmoPolicy,
    resetGizmoTransform,
    saveCurrentGizmoSettings,
    setGizmoCustomPivot,
    setGizmoPivotMode,
    toggleGizmoSpace,
  } from "#lib/render/gizmoCommit.svelte.js";
  import { parseFiniteNumber, parseSnapValue, type PivotMode } from "#lib/render/gizmoSettings.js";
  import { formatGizmoErrorChip } from "#lib/render/gizmoControlsModel.js";
  import {
    applyFov,
    resetFov,
    saveFov,
    syncVariantModalOpen,
    toggleDamping,
    toggleVariantModalOpen,
  } from "#lib/state/cameraPreferences.js";
  import Icon from "./icons/Icon.svelte";
  import type { IconName } from "./icons/icons";
  import Dropdown from "./Dropdown.svelte";
  import VariantModal from "./VariantModal.svelte";

  // The toolbar toggles live on the shared RendererKit (the page keeps it
  // for the sidebar tabs); mode + gate status come from the Viewport's
  // gizmo wiring.
  let {
    viewer,
    gizmoMode = $bindable(),
    gizmoMessage,
    attachable,
    disabled = false,
  }: {
    viewer: RendererKit;
    gizmoMode: GizmoMode;
    gizmoMessage: string | null;
    attachable: boolean;
    disabled?: boolean;
  } = $props();

  let showFovSlider = $state<boolean>(false);
  let gizmoSegments = $state<HTMLDivElement | null>(null);

  $effect(() => {
    variantModalState.open = syncVariantModalOpen(
      stageState.variantInventory.length > 0,
      disabled,
      variantModalState.open,
    );
  });

  const gizmoModes: { mode: GizmoMode; label: string; title: string; icon: IconName }[] = [
    {
      mode: "translate",
      label: "Move",
      title: "Move the selected prim (viewport gizmo)",
      icon: "move",
    },
    {
      mode: "rotate",
      label: "Rotate",
      title: "Rotate the selected prim (XYZ Euler degrees)",
      icon: "rotate",
    },
    { mode: "scale", label: "Scale", title: "Scale the selected prim", icon: "scale" },
  ];

  let gizmoIndex = $derived(
    Math.max(
      0,
      gizmoModes.findIndex((item) => item.mode === gizmoMode),
    ),
  );

  const errorChip = $derived(formatGizmoErrorChip(gizmoMessage));

  const PIVOT_OPTIONS = [
    { value: "bboxCenter", label: "Pivot: Box" },
    { value: "primOrigin", label: "Pivot: Origin" },
    { value: "custom", label: "Pivot: Custom" },
  ];

  const TIMING_OPTIONS = [
    { value: "auto", label: "Time: Auto" },
    { value: "default", label: "Time: Default" },
    { value: "playhead", label: "Time: Key at frame" },
  ];

  function onCustomPivotChange(axis: 0 | 1 | 2, event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const next: [number, number, number] = [...gizmoPolicy.customPivot];
    next[axis] = parseFiniteNumber(input.value, gizmoPolicy.customPivot[axis]);
    setGizmoCustomPivot(next[0], next[1], next[2]);
    if (input.value !== String(next[axis])) input.value = String(next[axis]);
  }

  function onSnapChange(event: Event, field: "translateSnap" | "rotateSnapDeg" | "scaleSnap") {
    const input = event.currentTarget as HTMLInputElement;
    const next = parseSnapValue(input.value, gizmoPolicy[field]);
    gizmoPolicy[field] = next;
    if (input.value !== String(next)) input.value = String(next);
    saveCurrentGizmoSettings();
  }

  function selectGizmo(mode: GizmoMode) {
    if (!attachable) return;
    gizmoMode = mode;
  }

  function onGizmoKeydown(event: KeyboardEvent, index: number) {
    if (!attachable) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      selectGizmo(gizmoModes[index].mode);
      return;
    }
    let next: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      next = (index + 1) % gizmoModes.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      next = (index - 1 + gizmoModes.length) % gizmoModes.length;
    } else if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = gizmoModes.length - 1;
    }
    if (next === null) return;
    event.preventDefault();
    selectGizmo(gizmoModes[next].mode);
    gizmoSegments?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus();
  }

  // Mouse clicks on any toolbar button must not leave focus behind: the
  // viewport's global keys would act on it instead (reset-view re-fires on
  // Space). Keyboard activation (detail 0) keeps focus — the gizmo radios
  // rely on it for roving-tabindex navigation. An action, not an onclick
  // attribute, so the non-interactive container stays non-interactive.
  function releaseMouseFocus(node: HTMLElement) {
    const onClick = (event: MouseEvent) => {
      if (event.detail > 0) (event.target as HTMLElement).closest("button")?.blur();
    };
    node.addEventListener("click", onClick);
    return { destroy: () => node.removeEventListener("click", onClick) };
  }
</script>

<div class="top-toolbar" class:disabled inert={disabled} use:releaseMouseFocus>
  <button
    class="tool-btn bar-icon-btn"
    disabled={!editState.canUndo}
    onclick={() => void editState.undo()}
    title="Undo (Ctrl+Z)"
    aria-label="Undo"
  >
    <Icon name="undo" size={16} />
  </button>
  <button
    class="tool-btn bar-icon-btn"
    disabled={!editState.canRedo}
    onclick={() => void editState.redo()}
    title="Redo (Ctrl+Y or Ctrl+Shift+Z)"
    aria-label="Redo"
  >
    <Icon name="redo" size={16} />
  </button>

  <div class="tile camera-tile" role="group" aria-label="Camera">
    <span class="tile-anchor" aria-hidden="true">
      <Icon name="camera" size={16} />
      <span>View</span>
    </span>
    <button
      class="tool-btn tile-btn"
      onclick={() => {
        tabsState.forgetActiveCamera();
        viewer.resetCameraView();
      }}
      title="Reset View"
      aria-label="Reset View"
    >
      <Icon name="reset" size={16} />
    </button>

    <div class="fov-wrap">
      <button
        class="tool-btn tile-btn"
        onclick={() => (showFovSlider = !showFovSlider)}
        title="Field of View"
        aria-label="Field of View"
        aria-expanded={showFovSlider}
      >
        <Icon name="fov" size={16} />
      </button>
      {#if showFovSlider}
        <div class="slider-dropdown">
          <span class="fov-value">{Math.round(viewer.fov)}°</span>
          <input
            type="range"
            class="slider"
            aria-label="Field of View"
            min="10"
            max="120"
            step="1"
            value={viewer.fov}
            oninput={(event) => applyFov(viewer, Number((event.currentTarget as HTMLInputElement).value))}
            onchange={() => saveFov(viewer)}
          />
          <button
            type="button"
            class="slider-reset"
            title="Reset Field of View"
            aria-label="Reset Field of View"
            onclick={() => resetFov(viewer)}
          >
            <Icon name="reset" size={12} />
          </button>
        </div>
      {/if}
    </div>

    <button
      class="tool-btn tile-btn"
      class:on={viewer.enableDamping}
      aria-pressed={viewer.enableDamping}
      onclick={() => toggleDamping(viewer)}
      title="Toggle Camera Inertia"
      aria-label="Toggle Camera Inertia"
    >
      <Icon name={viewer.enableDamping ? "inertia-on" : "inertia-off"} size={16} />
    </button>
  </div>

  <div class="tile gizmo-tile">
    <span class="tile-anchor" aria-hidden="true">
      <Icon name="box" size={16} />
      <span>Gizmo</span>
    </span>
    <div
      class="gizmo-segments"
      role="radiogroup"
      aria-label="Transform gizmo"
      aria-disabled={!attachable}
      bind:this={gizmoSegments}
    >
      <span class="gizmo-thumb" aria-hidden="true" style:transform={`translateX(${gizmoIndex * 100}%)`}
      ></span>
      {#each gizmoModes as item, index (item.mode)}
        <button
          class="tool-btn gizmo-btn"
          class:active={gizmoMode === item.mode}
          role="radio"
          aria-checked={gizmoMode === item.mode}
          aria-label={item.label}
          title={item.title}
          tabindex={gizmoMode === item.mode ? 0 : -1}
          disabled={!attachable}
          onclick={() => selectGizmo(item.mode)}
          onkeydown={(event) => onGizmoKeydown(event, index)}
        >
          <Icon name={item.icon} size={16} />
        </button>
      {/each}
    </div>
    <div class="gizmo-extras">
      <button
        type="button"
        class="tool-btn gizmo-extra-btn"
        data-testid="gizmo-space-toggle"
        title="Toggle gizmo world/local axes (scale always uses local axes)"
        onclick={() => toggleGizmoSpace()}>{gizmoPolicy.space === "world" ? "World" : "Local"}</button
      >
      <button
        type="button"
        class="tool-btn gizmo-extra-btn"
        class:on={gizmoPolicy.snapEnabled}
        data-testid="gizmo-snap-toggle"
        aria-pressed={gizmoPolicy.snapEnabled}
        title="Toggle transform snap increments"
        onclick={() => {
          gizmoPolicy.snapEnabled = !gizmoPolicy.snapEnabled;
          saveCurrentGizmoSettings();
        }}>Snap</button
      >
      {#if gizmoPolicy.snapEnabled}
        <input
          type="number"
          class="gizmo-snap-input"
          step="0.1"
          min="0.0001"
          aria-label="Translate snap"
          value={gizmoPolicy.translateSnap}
          onchange={(event) => onSnapChange(event, "translateSnap")}
        />
        <input
          type="number"
          class="gizmo-snap-input"
          step="1"
          min="0.0001"
          aria-label="Rotate snap degrees"
          value={gizmoPolicy.rotateSnapDeg}
          onchange={(event) => onSnapChange(event, "rotateSnapDeg")}
        />
        <input
          type="number"
          class="gizmo-snap-input"
          step="0.05"
          min="0.0001"
          aria-label="Scale snap"
          value={gizmoPolicy.scaleSnap}
          onchange={(event) => onSnapChange(event, "scaleSnap")}
        />
      {/if}
    </div>
    <div class="gizmo-extras">
      <div class="gizmo-pivot-wrap" data-testid="gizmo-pivot-mode">
        <Dropdown
          value={gizmoPolicy.pivotMode}
          options={PIVOT_OPTIONS}
          ariaLabel="Gizmo pivot mode"
          disabled={!attachable}
          compact
          onchange={(value) => setGizmoPivotMode(value as PivotMode)}
        />
      </div>
      <div
        class="gizmo-timing-wrap"
        data-testid="gizmo-timing-mode"
        title="Auto: default on static stages, current frame on animated stages. Default: always default. Key at frame: write a key at the current frame and keep the default value. Existing neighbor curve samples are left untouched; interpolation between keys follows USD curves."
      >
        <Dropdown
          value={gizmoPolicy.timing}
          options={TIMING_OPTIONS}
          ariaLabel="Gizmo timing mode"
          disabled={!attachable}
          compact
          onchange={(value) => {
            gizmoPolicy.timing = value as TransformWriteTiming;
            saveCurrentGizmoSettings();
          }}
        />
      </div>
      {#if gizmoPolicy.pivotMode === "custom"}
        <input
          type="number"
          class="gizmo-snap-input"
          step="0.1"
          aria-label="Pivot X"
          value={gizmoPolicy.customPivot[0]}
          onchange={(event) => onCustomPivotChange(0, event)}
        />
        <input
          type="number"
          class="gizmo-snap-input"
          step="0.1"
          aria-label="Pivot Y"
          value={gizmoPolicy.customPivot[1]}
          onchange={(event) => onCustomPivotChange(1, event)}
        />
        <input
          type="number"
          class="gizmo-snap-input"
          step="0.1"
          aria-label="Pivot Z"
          value={gizmoPolicy.customPivot[2]}
          onchange={(event) => onCustomPivotChange(2, event)}
        />
      {/if}
      <button
        type="button"
        class="tool-btn gizmo-extra-btn"
        data-testid="gizmo-reset"
        title="Reset translate/rotateXYZ/scale values in this stack to identity"
        disabled={!attachable}
        onclick={() => void resetGizmoTransform()}>Reset</button
      >
      <button
        type="button"
        class="tool-btn gizmo-extra-btn"
        data-testid="gizmo-clear"
        title="Clear local transform overrides on this edit target (undoable)"
        disabled={!attachable}
        onclick={() => void clearGizmoTransformOverride()}>Clear</button
      >
    </div>
    {#if gizmoPolicy.prototypeWarning}
      <div
        class="gizmo-prototype-warning"
        data-testid="gizmo-prototype-warning"
        title={gizmoPolicy.prototypeWarning}
      >
        {gizmoPolicy.prototypeWarning}
      </div>
    {/if}
  </div>
  {#if errorChip}
    <button
      type="button"
      class="gizmo-error-chip"
      data-testid="gizmo-error-chip"
      title={errorChip.title}
      aria-label={errorChip.title}
      onclick={() => clearGizmoError()}
    >
      ⚠ {errorChip.text}
    </button>
  {/if}

  {#if stageState.variantInventory.length > 0}
    <button
      class="tool-btn variant-btn"
      title="Variants"
      aria-label="Variants"
      aria-haspopup="dialog"
      aria-expanded={variantModalState.open}
      onclick={() => (variantModalState.open = toggleVariantModalOpen(variantModalState.open))}
    >
      <Icon name="layers" size={16} />
      <span>Variants</span>
      {#if stageState.hasVariantOverrides()}
        <span class="variant-dot" aria-hidden="true"></span>
      {/if}
    </button>
  {/if}

  <div class="triangle-count" title={viewer.triangleCount.toLocaleString()}>
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M12 2L2 22h20L12 2z"></path>
    </svg>
    <span>{formatCompactCount(viewer.triangleCount)}</span>
  </div>
</div>

{#if variantModalState.open && !disabled && stageState.variantInventory.length > 0}
  <VariantModal onClose={() => (variantModalState.open = false)} />
{/if}

<style>
  .top-toolbar {
    position: absolute;
    top: 10px;
    left: 50%;
    transform: translateX(-50%);
    width: max-content;
    max-width: calc(100% - 20px);
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 6px;
    background: var(--toolbar-bg);
    padding: 5px 8px;
    border-radius: 7px;
    border: 1px solid var(--control-border);
    z-index: 10;
    backdrop-filter: blur(4px);
    align-items: center;
  }

  .top-toolbar .tool-btn {
    white-space: nowrap;
    min-width: 0;
    flex-shrink: 0;
  }

  .top-toolbar .bar-icon-btn,
  .top-toolbar .tile-btn {
    padding: 0;
    width: 26px;
    height: 26px;
    justify-content: center;
    gap: 0;
  }

  .top-toolbar .tile-btn {
    width: 24px;
    height: 24px;
    border-radius: 5px;
  }

  .top-toolbar .tool-btn:focus-visible {
    outline: 2px solid var(--focus-border);
    outline-offset: 1px;
  }

  .tile {
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 2px 3px;
    border-radius: 8px;
    background: var(--control-bg);
    flex-shrink: 0;
  }

  .tile-anchor {
    display: flex;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    width: auto;
    height: 22px;
    padding: 0 6px 0 4px;
    gap: 5px;
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    white-space: nowrap;
    background: transparent;
    border: none;
    color: var(--text-mid);
    cursor: default;
    user-select: none;
    flex-shrink: 0;
  }

  .top-toolbar .tile-btn:hover:not(:disabled) {
    background: var(--control-bg-hover);
    color: var(--text-bright);
  }

  .top-toolbar .tile-btn.on,
  .top-toolbar .tile-btn.on:hover:not(:disabled) {
    color: var(--accent);
  }

  .variant-btn {
    position: relative;
    width: auto;
    height: 26px;
    padding: 0 7px;
    gap: 5px;
    justify-content: center;
  }

  .variant-dot {
    position: absolute;
    top: 3px;
    right: 3px;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--accent);
    pointer-events: none;
  }

  .fov-wrap {
    position: relative;
    display: flex;
  }

  .gizmo-segments {
    --gizmo-seg: 24px;
    position: relative;
    display: grid;
    grid-template-columns: repeat(3, var(--gizmo-seg));
    padding: 0;
    border-radius: 6px;
  }

  .top-toolbar .gizmo-btn {
    position: relative;
    z-index: 1;
    width: var(--gizmo-seg);
    height: 24px;
    padding: 0;
    justify-content: center;
    gap: 0;
    border-radius: 4px;
    transition: none;
  }

  .top-toolbar .gizmo-btn:hover:not(:disabled) {
    background: transparent;
  }

  .top-toolbar .gizmo-btn:hover:not(:disabled):not(.active) {
    color: var(--text-bright);
  }

  .top-toolbar .gizmo-btn.active {
    background: transparent;
    color: var(--accent-contrast);
  }

  .gizmo-thumb {
    position: absolute;
    top: 0;
    left: 0;
    width: var(--gizmo-seg);
    height: 24px;
    border-radius: 4px;
    background: var(--accent);
    transition: transform 160ms ease;
    pointer-events: none;
  }

  .gizmo-segments[aria-disabled="true"] .gizmo-thumb {
    opacity: 0.4;
  }

  .gizmo-extras {
    display: flex;
    align-items: center;
    gap: 4px;
    margin-left: 4px;
  }

  .top-toolbar .gizmo-extra-btn {
    height: 24px;
    padding: 0 6px;
    font-size: 11px;
    white-space: nowrap;
  }

  .top-toolbar .gizmo-extra-btn.on {
    color: var(--accent);
  }

  .gizmo-pivot-wrap {
    width: 112px;
    flex-shrink: 0;
  }

  .gizmo-timing-wrap {
    width: 132px;
    flex-shrink: 0;
  }

  .gizmo-snap-input {
    width: 52px;
    height: 22px;
    padding: 0 4px;
    font-size: 11px;
    background: var(--control-bg);
    border: 1px solid var(--control-border);
    border-radius: 4px;
    color: var(--text);
  }

  .gizmo-error-chip {
    background: none;
    border: none;
    padding: 0 4px;
    font: inherit;
    font-size: 12px;
    color: var(--warning-soft);
    cursor: pointer;
    max-width: 300px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .gizmo-prototype-warning {
    font-size: 11px;
    padding: 2px 6px;
    border: 1px solid var(--control-border);
    border-radius: 4px;
    max-width: 260px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--warning-soft);
  }

  /* No stage open: visible but inert (inert blocks interaction + focus;
     pointer-events covers older WebKitGTK). */
  .top-toolbar.disabled {
    opacity: 0.5;
    pointer-events: none;
  }

  .slider-dropdown {
    position: absolute;
    top: 100%;
    left: 50%;
    transform: translateX(-50%);
    margin-top: 8px;
    background: var(--panel);
    border: 1px solid var(--control-border);
    padding: 10px 14px;
    border-radius: 6px;
    box-shadow: 0 4px 12px var(--shadow);
    display: flex;
    align-items: center;
    gap: 8px;
    z-index: 20;
    width: 200px;
  }

  .slider-dropdown .slider {
    flex: 1;
    min-width: 0;
    width: auto;
    margin-top: 0;
  }

  .fov-value {
    min-width: 32px;
    text-align: right;
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    color: var(--text-bright);
  }

  .slider-reset {
    display: flex;
    align-items: center;
    background: none;
    border: none;
    padding: 2px;
    color: var(--text-dim);
    cursor: pointer;
  }

  .slider-reset:hover {
    color: var(--text-bright);
  }

  .triangle-count {
    font-family: monospace;
    font-size: 12px;
    color: var(--syntax-cyan);
    padding-left: 10px;
    border-left: 1px solid var(--control-border);
    display: flex;
    align-items: center;
    gap: 5px;
    height: 24px;
    flex-shrink: 0;
  }
</style>
