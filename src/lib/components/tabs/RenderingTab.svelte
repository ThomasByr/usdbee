<script lang="ts">
  import { onMount } from "svelte";
  import {
    compatState,
    loadCompatReport,
    setBannerEnabled,
    setCompatMode,
    type CompatMode,
  } from "$lib/state/compatState.svelte";

  let {
    maxFps = $bindable(),
    renderScale = $bindable(),
    saveGraphicsPreferences,
    toneMapping = $bindable(),
    toneExposure = $bindable(),
    ambientIntensity = $bindable(),
    dirIntensity = $bindable(),
    shadowsEnabled = $bindable(),
    shadowMapSize = $bindable(),
    shadowMapType = $bindable(),
    anisotropy = $bindable(),
    envMapIntensity = $bindable(),
    backgroundColor = $bindable(),
    lightAzimuth = $bindable(),
    lightElevation = $bindable(),
    lightingSource = $bindable(),
    sceneLightScale = $bindable(),
    lightUnits = $bindable("usd"),
    transmissionMode = $bindable(),
    transmissionQuality = $bindable(),
    normalMapStrength = $bindable(),
    normalMapFlipGreen = $bindable(),
    clearcoatScale = $bindable(),
    clearcoatRoughnessScale = $bindable(),
    roughnessScale = $bindable(),
    metalnessScale = $bindable(),
    udimMipmaps = $bindable(),
    shadowBiasScale = $bindable(),
    cameras = [],
    activeCameraPath = null,
    pickCamera = async (_path: string | null) => {},
  } = $props<any>();

  // The select shows what the viewer is framed from, never what was clicked:
  // an orbit clears the pin, so the value falls back to the free camera.
  let cameraSelection = $derived<string>(activeCameraPath ?? "free");
  let cameraError = $state<string | null>(null);

  // The scale spans five decades, so the slider works in log10: a linear track
  // put the default 1.0 at 0.1% of its width.
  let logLightScale = $derived(Math.log10(sceneLightScale));

  // App-level state, not a viewer setting: load it here too, so the row is
  // right when Settings is the first thing the user opens.
  onMount(() => {
    void loadCompatReport();
  });

  let compatError = $state<string | null>(null);
  // The select follows the file, not the running process: the stored mode is
  // what the next launch applies. Empty while there is no mode to show.
  let compatMode = $derived<CompatMode | "">(compatState.storedMode ?? "");
  const COMPAT_MODES: { value: CompatMode; label: string }[] = [
    { value: "auto", label: "Auto (detect)" },
    { value: "on", label: "Force on" },
    { value: "off", label: "Force off" },
  ];
  // One label list, so the restart hint can never disagree with the options.
  let storedModeLabel = $derived(
    COMPAT_MODES.find((entry) => entry.value === compatState.storedMode)?.label ?? "",
  );

  // Non-Linux builds report WebKitGTK 0.0.0: the guard has nothing to act on.
  let compatApplies = $derived(compatState.report !== null && compatState.report.webkit_version !== "0.0.0");

  // The context line only decorates the guard: hidden when the guard cannot apply.
  let compatContext = $derived(
    compatState.report === null || compatState.report.webkit_version === "0.0.0"
      ? ""
      : [
          `WebKitGTK ${compatState.report.webkit_version}`,
          compatState.report.nvidia_version && `NVIDIA ${compatState.report.nvidia_version}`,
          compatState.report.x11 ? "X11" : "Wayland",
        ]
          .filter((part) => part)
          .join(" · "),
  );

  async function onCompatChange(event: Event) {
    const select = event.currentTarget as HTMLSelectElement;
    compatError = null;
    const error = await setCompatMode(select.value as CompatMode);
    // A rejected write stored nothing: put the stored mode back.
    if (error !== null) {
      compatError = error;
      select.value = compatMode;
    }
  }

  async function onCameraChange(event: Event) {
    const select = event.currentTarget as HTMLSelectElement;
    const value = select.value;
    cameraError = null;
    try {
      await pickCamera(value === "free" ? null : value);
    } catch (e) {
      cameraError = e instanceof Error ? e.message : String(e);
    }
    // A failed pick leaves the viewer on its camera: put the select back.
    select.value = cameraSelection;
  }

  // The preference hides the banner for good, with no restart: the bar reads
  // the same state.
  function onBannerToggle(event: Event) {
    setBannerEnabled((event.currentTarget as HTMLInputElement).checked);
  }
</script>

<div class="settings-panel">
  <div class="settings-group">
    <h3>View</h3>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Camera
      <select class="dropdown" value={cameraSelection} onchange={onCameraChange}>
        <option value="free">Free camera</option>
        {#each cameras as camera (camera.path)}
          <option value={camera.path}>{camera.name || camera.path}</option>
        {/each}
      </select>
    </label>
    {#if cameraError}
      <p style="margin:0; font-size:11px; color:var(--danger);">{cameraError}</p>
    {/if}
    {#if cameras.length === 0}
      <p style="margin:0; font-size:11px; color:var(--text-muted);">This stage has no cameras.</p>
    {/if}
    <div
      style="display: flex; align-items: center; justify-content: space-between; font-size: 13px; margin-top: 4px;"
    >
      <span>Background Color</span>
      <div style="display: flex; gap: 8px; align-items: center;">
        <button class="reset-btn" onclick={() => (backgroundColor = "#1e1e1e")} title="Reset Background"
          >Reset</button
        >
        <input type="color" bind:value={backgroundColor} />
      </div>
    </div>
  </div>

  <div class="settings-group">
    <h3>Performance</h3>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px;">
      Max FPS: {maxFps === 0 ? "Uncapped" : maxFps}
      <select bind:value={maxFps} class="dropdown">
        <option value={0}>Uncapped</option>
        <option value={120}>120 FPS</option>
        <option value={60}>60 FPS</option>
        <option value={30}>30 FPS</option>
        <option value={15}>15 FPS</option>
      </select>
    </label>
  </div>

  <div class="settings-group">
    <h3>Lighting Source</h3>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Source
      <select bind:value={lightingSource} onchange={saveGraphicsPreferences} class="dropdown">
        <option value="auto">Auto (stage lights when present)</option>
        <option value="scene">Stage Lights Only</option>
        <option value="studio">Studio Rig Only</option>
      </select>
    </label>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Light Units
      <select bind:value={lightUnits} onchange={saveGraphicsPreferences} class="dropdown">
        <option value="usd">USD (physical)</option>
        <option value="raw">Raw (legacy)</option>
      </select>
    </label>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Scene Light Scale: ×{sceneLightScale.toFixed(2)}
      <input
        type="range"
        class="slider"
        min="-2"
        max="3"
        step="0.01"
        value={logLightScale}
        oninput={(e) => (sceneLightScale = 10 ** Number(e.currentTarget.value))}
        onchange={saveGraphicsPreferences}
      />
    </label>
    <p style="margin:0; font-size:11px; color:var(--text-muted);">
      The sun position and the ambient/directional sliders below apply to the studio rig only.
    </p>
  </div>

  <div class="settings-group">
    <h3>Lighting & Exposure</h3>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Tone Mapping Exposure: {toneExposure.toFixed(1)}
      <input type="range" class="slider" min="0" max="5" step="0.1" bind:value={toneExposure} />
    </label>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Ambient Light Intensity: {ambientIntensity.toFixed(1)}
      <input type="range" class="slider" min="0" max="2" step="0.1" bind:value={ambientIntensity} />
    </label>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Directional Light Intensity: {dirIntensity.toFixed(1)}
      <input type="range" class="slider" min="0" max="5" step="0.1" bind:value={dirIntensity} />
    </label>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Shadow Bias Scale: {shadowBiasScale.toFixed(1)}
      <input
        type="range"
        class="slider"
        min="0.1"
        max="10"
        step="0.1"
        bind:value={shadowBiasScale}
        onchange={saveGraphicsPreferences}
      />
    </label>
  </div>

  <div class="settings-group">
    <h3>Sun Positioning</h3>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Azimuth (Rotation): {Math.round(lightAzimuth)}°
      <input type="range" class="slider" min="-180" max="180" step="1" bind:value={lightAzimuth} />
    </label>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Elevation (Height): {Math.round(lightElevation)}°
      <input type="range" class="slider" min="0" max="90" step="1" bind:value={lightElevation} />
    </label>
  </div>

  <div class="settings-group">
    <h3>Shadows</h3>
    <label style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
      <span style="display:flex; align-items:center; gap:8px;">
        <input type="checkbox" bind:checked={shadowsEnabled} onchange={saveGraphicsPreferences} /> Enable Shadows
      </span>
    </label>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Shadow Map Resolution
      <select bind:value={shadowMapSize} onchange={saveGraphicsPreferences} class="dropdown">
        <option value={512}>512x512</option>
        <option value={1024}>1024x1024</option>
        <option value={2048}>2048x2048 (Default)</option>
        <option value={4096}>4096x4096</option>
      </select>
    </label>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Shadow Type
      <select bind:value={shadowMapType} onchange={saveGraphicsPreferences} class="dropdown">
        <option value="Basic">Basic (Fastest)</option>
        <option value="PCF">PCF (Simple Filter)</option>
        <option value="PCFSoft">PCF Soft (Good Default)</option>
        <option value="VSM">VSM (Variance Soft)</option>
      </select>
    </label>
  </div>

  <div class="settings-group">
    <h3>Quality & Textures</h3>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Render Resolution Scale: {Math.round(renderScale * 100)}%
      <input
        type="range"
        class="slider"
        min="0.1"
        max="2.0"
        step="0.1"
        bind:value={renderScale}
        onchange={saveGraphicsPreferences}
      />
    </label>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Anisotropic Filtering: {anisotropy}x
      <select bind:value={anisotropy} onchange={saveGraphicsPreferences} class="dropdown">
        <option value={1}>1x (Off)</option>
        <option value={2}>2x</option>
        <option value={4}>4x</option>
        <option value={8}>8x</option>
        <option value={16}>16x (Max Quality)</option>
      </select>
    </label>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Tone Mapping Algorithm
      <select bind:value={toneMapping} onchange={saveGraphicsPreferences} class="dropdown">
        <option value="ACESFilmic">ACES Filmic (Cinematic)</option>
        <option value="AgX">AgX (Filmic V2)</option>
        <option value="Reinhard">Reinhard (Flatter HDR)</option>
        <option value="Linear">Linear (Raw)</option>
      </select>
    </label>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Global Environment Reflection Intensity: {envMapIntensity.toFixed(1)}
      <input
        type="range"
        class="slider"
        min="0.0"
        max="3.0"
        step="0.1"
        bind:value={envMapIntensity}
        onchange={saveGraphicsPreferences}
      />
    </label>
    <label style="display:flex; align-items:center; gap:8px;">
      <input type="checkbox" bind:checked={udimMipmaps} onchange={saveGraphicsPreferences} /> UDIM Atlas Mipmaps
      (Experimental)
    </label>
  </div>

  <div class="settings-group">
    <h3>Materials</h3>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Glass Materials
      <select bind:value={transmissionMode} onchange={saveGraphicsPreferences} class="dropdown">
        <option value="screen-space">Screen-space (default)</option>
        <option value="opaque">Opaque</option>
      </select>
    </label>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Transmission Quality: {Math.round(transmissionQuality * 100)}%
      <input
        type="range"
        class="slider"
        min="0.25"
        max="1"
        step="0.05"
        bind:value={transmissionQuality}
        onchange={saveGraphicsPreferences}
      />
    </label>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Normal Map Strength: {normalMapStrength.toFixed(1)}
      <input
        type="range"
        class="slider"
        min="0"
        max="2"
        step="0.1"
        bind:value={normalMapStrength}
        onchange={saveGraphicsPreferences}
      />
    </label>
    <label style="display:flex; align-items:center; gap:8px;">
      <input type="checkbox" bind:checked={normalMapFlipGreen} onchange={saveGraphicsPreferences} /> Flip Normal
      Map Green (DirectX)
    </label>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Clearcoat Scale: {clearcoatScale.toFixed(1)}
      <input
        type="range"
        class="slider"
        min="0"
        max="2"
        step="0.1"
        bind:value={clearcoatScale}
        onchange={saveGraphicsPreferences}
      />
    </label>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Clearcoat Roughness Scale: {clearcoatRoughnessScale.toFixed(1)}
      <input
        type="range"
        class="slider"
        min="0"
        max="2"
        step="0.1"
        bind:value={clearcoatRoughnessScale}
        onchange={saveGraphicsPreferences}
      />
    </label>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Roughness Scale: {roughnessScale.toFixed(1)}
      <input
        type="range"
        class="slider"
        min="0"
        max="2"
        step="0.1"
        bind:value={roughnessScale}
        onchange={saveGraphicsPreferences}
      />
    </label>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Metalness Scale: {metalnessScale.toFixed(1)}
      <input
        type="range"
        class="slider"
        min="0"
        max="2"
        step="0.1"
        bind:value={metalnessScale}
        onchange={saveGraphicsPreferences}
      />
    </label>
  </div>

  <div class="settings-group" id="compat-group">
    <h3>Compatibility</h3>
    <label style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Hardware compositing
      <select
        class="dropdown"
        value={compatMode}
        disabled={compatState.report === null || !compatApplies}
        onchange={onCompatChange}
      >
        {#if compatState.report === null}
          <option value="">Compatibility status unavailable</option>
        {:else}
          {#each COMPAT_MODES as mode (mode.value)}
            <option value={mode.value}>{mode.label}</option>
          {/each}
        {/if}
      </select>
    </label>
    <label class="compat-banner-toggle">
      <input
        type="checkbox"
        checked={compatState.bannerEnabled}
        disabled={compatState.report === null || !compatApplies}
        onchange={onBannerToggle}
      />
      Show the compatibility warning
    </label>
    {#if compatState.report !== null && !compatApplies}
      <p style="margin:0; font-size:11px; color:var(--text-muted);">
        Not applicable on this platform: this guard covers a WebKitGTK defect on Linux. Windows and macOS use
        the operating system's webview, where no equivalent fence leak is known.
      </p>
    {/if}
    {#if compatState.report}
      <p class="compat-reason" style="margin:0; font-size:11px; color:var(--text-muted);">
        {compatState.report.reason}
      </p>
      <p style="margin:0; font-size:11px; color:var(--text-muted);">{compatContext}</p>
    {/if}
    {#if compatError}
      <p role="alert" style="margin:0; font-size:11px; color:var(--danger);">{compatError}</p>
    {/if}
    {#if compatState.pendingRestart}
      <p class="compat-restart">Restart usdbee to apply: {storedModeLabel}</p>
    {/if}
  </div>
</div>

<style>
  .compat-banner-toggle {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 13px;
  }

  .compat-restart {
    align-self: flex-start;
    margin: 0;
    padding: 4px 8px;
    border: 1px solid var(--warning);
    border-radius: 4px;
    color: var(--warning);
    font-size: 12px;
    font-weight: 500;
  }
</style>
