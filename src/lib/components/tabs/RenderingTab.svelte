<script lang="ts">
  import { onMount } from "svelte";
  import Dropdown from "#lib/components/Dropdown.svelte";
  import SliderField from "#lib/components/SliderField.svelte";
  import {
    compatState,
    loadCompatReport,
    setBannerEnabled,
    setCompatMode,
    type CompatMode,
  } from "#lib/state/compatState.svelte.js";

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
    transmissionThickness = $bindable(),
    normalMapStrength = $bindable(),
    normalMapFlipGreen = $bindable(),
    clearcoatScale = $bindable(),
    clearcoatRoughnessScale = $bindable(),
    roughnessScale = $bindable(),
    metalnessScale = $bindable(),
    udimMipmaps = $bindable(),
    shadowBiasScale = $bindable(),
    maxExrSize = $bindable(2048),
    cameras = [],
    activeCameraPath = null,
    pickCamera = async (_path: string | null) => {},
  } = $props<any>();

  // The dropdown shows what the viewer is framed from, never what was clicked:
  // an orbit clears the pin, so the value falls back to the free camera.
  let cameraSelection = $derived<string>(activeCameraPath ?? "free");
  let cameraOptions = $derived([
    { value: "free", label: "Free camera" },
    ...cameras.map((camera: { path: string; name?: string }) => ({
      value: camera.path,
      label: camera.name || camera.path,
    })),
  ]);
  let cameraError = $state<string | null>(null);

  // App-level state, not a viewer setting: load it here too, so the row is
  // right when Settings is the first thing the user opens.
  onMount(() => {
    void loadCompatReport();
  });

  let compatError = $state<string | null>(null);
  // The dropdown follows the file, not the running process: the stored mode is
  // what the next launch applies. Empty while there is no mode to show.
  let compatMode = $derived<CompatMode | "">(compatState.storedMode ?? "");
  const COMPAT_MODES: { value: CompatMode; label: string }[] = [
    { value: "auto", label: "Auto (detect)" },
    { value: "on", label: "Force on" },
    { value: "off", label: "Force off" },
  ];
  let compatOptions = $derived(
    compatState.report === null ? [{ value: "", label: "Compatibility status unavailable" }] : COMPAT_MODES,
  );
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

  async function onCompatChange(value: string) {
    compatError = null;
    const error = await setCompatMode(value as CompatMode);
    if (error !== null) compatError = error;
  }

  async function onCameraChange(value: string) {
    cameraError = null;
    try {
      await pickCamera(value === "free" ? null : value);
    } catch (e) {
      cameraError = e instanceof Error ? e.message : String(e);
    }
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
    <div style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Camera
      <Dropdown
        ariaLabel="Camera"
        value={cameraSelection}
        options={cameraOptions}
        onchange={(v) => void onCameraChange(v as string)}
      />
    </div>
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
    <div style="display:flex; flex-direction:column; align-items:flex-start; gap:4px;">
      Max FPS: {maxFps === 0 ? "Uncapped" : maxFps}
      <Dropdown
        ariaLabel="Max FPS"
        value={maxFps}
        options={[
          { value: 0, label: "Uncapped" },
          { value: 120, label: "120 FPS" },
          { value: 60, label: "60 FPS" },
          { value: 30, label: "30 FPS" },
          { value: 15, label: "15 FPS" },
        ]}
        onchange={(v) => {
          maxFps = v as number;
          saveGraphicsPreferences();
        }}
      />
    </div>
  </div>

  <div class="settings-group">
    <h3>Lighting Source</h3>
    <div style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Source
      <Dropdown
        ariaLabel="Lighting Source"
        value={lightingSource}
        options={[
          {
            value: "auto",
            label: "Auto",
            detail: "Enabled stage lights, else studio rig; studio environment if no dome",
          },
          {
            value: "scene",
            label: "Stage Lights Only",
            detail: "Ignore the studio rig; scene lights only",
          },
          {
            value: "studio",
            label: "Studio Rig Only",
            detail: "Ignore scene lights; built-in studio rig",
          },
        ]}
        onchange={(v) => {
          lightingSource = v as string;
          saveGraphicsPreferences();
        }}
      />
    </div>
    <div style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Light Units
      <Dropdown
        ariaLabel="Light Units"
        value={lightUnits}
        options={[
          { value: "usd", label: "USD", detail: "Physical units (nits and exposure stops)" },
          { value: "raw", label: "Raw", detail: "Legacy unnormalized intensities" },
        ]}
        onchange={(v) => {
          lightUnits = v as string;
          saveGraphicsPreferences();
        }}
      />
    </div>
    <SliderField
      caption="Scene Light Scale"
      bind:value={sceneLightScale}
      min={-2}
      max={3}
      step={0.01}
      defaultValue={1}
      valueText={`×${sceneLightScale.toFixed(2)}`}
      encode={Math.log10}
      decode={(v) => 10 ** v}
      oncommit={saveGraphicsPreferences}
    />
    <p style="margin:0; font-size:11px; color:var(--text-muted);">
      The sun position and the ambient/directional sliders below apply to the studio rig only.
    </p>
  </div>

  <div class="settings-group">
    <h3>Lighting & Exposure</h3>
    <SliderField
      caption="Tone Mapping Exposure"
      bind:value={toneExposure}
      min={0}
      max={5}
      step={0.1}
      defaultValue={0.4}
      valueText={toneExposure.toFixed(1)}
      oncommit={saveGraphicsPreferences}
    />
    <SliderField
      caption="Ambient Light Intensity"
      bind:value={ambientIntensity}
      min={0}
      max={2}
      step={0.1}
      defaultValue={0.4}
      valueText={ambientIntensity.toFixed(1)}
      oncommit={saveGraphicsPreferences}
    />
    <SliderField
      caption="Directional Light Intensity"
      bind:value={dirIntensity}
      min={0}
      max={5}
      step={0.1}
      defaultValue={2.0}
      valueText={dirIntensity.toFixed(1)}
      oncommit={saveGraphicsPreferences}
    />
    <SliderField
      caption="Shadow Bias Scale"
      bind:value={shadowBiasScale}
      min={0.1}
      max={10}
      step={0.1}
      defaultValue={1.0}
      valueText={shadowBiasScale.toFixed(1)}
      oncommit={saveGraphicsPreferences}
    />
  </div>

  <div class="settings-group">
    <h3>Sun Positioning</h3>
    <SliderField
      caption="Azimuth (Rotation)"
      bind:value={lightAzimuth}
      min={-180}
      max={180}
      step={1}
      defaultValue={45}
      valueText={`${Math.round(lightAzimuth)}°`}
    />
    <SliderField
      caption="Elevation (Height)"
      bind:value={lightElevation}
      min={0}
      max={90}
      step={1}
      defaultValue={45}
      valueText={`${Math.round(lightElevation)}°`}
    />
  </div>

  <div class="settings-group">
    <h3>Shadows</h3>
    <label style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
      <span style="display:flex; align-items:center; gap:8px;">
        <input type="checkbox" bind:checked={shadowsEnabled} onchange={saveGraphicsPreferences} /> Enable Shadows
      </span>
    </label>
    <div style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Shadow Map Resolution
      <Dropdown
        ariaLabel="Shadow Map Resolution"
        value={shadowMapSize}
        options={[
          { value: 512, label: "512x512" },
          { value: 1024, label: "1024x1024" },
          { value: 2048, label: "2048x2048 (Default)" },
          { value: 4096, label: "4096x4096" },
        ]}
        onchange={(v) => {
          shadowMapSize = v as number;
          saveGraphicsPreferences();
        }}
      />
    </div>
    <div style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Shadow Type
      <Dropdown
        ariaLabel="Shadow Type"
        value={shadowMapType}
        options={[
          { value: "Basic", label: "Basic", detail: "Hard edges, lowest cost" },
          { value: "PCF", label: "PCF", detail: "Soft edges, balanced default" },
          { value: "VSM", label: "VSM", detail: "Softest, may show light bleeding" },
        ]}
        onchange={(v) => {
          shadowMapType = v as string;
          saveGraphicsPreferences();
        }}
      />
    </div>
  </div>

  <div class="settings-group">
    <h3>Quality & Textures</h3>
    <SliderField
      caption="Render Resolution Scale"
      bind:value={renderScale}
      min={0.1}
      max={2.0}
      step={0.1}
      defaultValue={1.0}
      valueText={`${Math.round(renderScale * 100)}%`}
      oncommit={saveGraphicsPreferences}
    />
    <div style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Anisotropic Filtering: {anisotropy}x
      <Dropdown
        ariaLabel="Anisotropic Filtering"
        value={anisotropy}
        options={[
          { value: 1, label: "1x (Off)" },
          { value: 2, label: "2x" },
          { value: 4, label: "4x" },
          { value: 8, label: "8x" },
          { value: 16, label: "16x (Max Quality)" },
        ]}
        onchange={(v) => {
          anisotropy = v as number;
          saveGraphicsPreferences();
        }}
      />
    </div>
    <div style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      EXR Max Resolution
      <Dropdown
        ariaLabel="EXR Max Resolution"
        value={maxExrSize}
        options={[
          { value: 2048, label: "2048 px (Default)" },
          { value: 4096, label: "4096 px" },
        ]}
        onchange={(v) => {
          maxExrSize = v as number;
          saveGraphicsPreferences();
        }}
      />
    </div>
    <div style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Tone Mapping Algorithm
      <Dropdown
        ariaLabel="Tone Mapping Algorithm"
        value={toneMapping}
        options={[
          { value: "ACESFilmic", label: "ACES Filmic", detail: "Cinematic filmic curve" },
          { value: "AgX", label: "AgX", detail: "Filmic v2, softer highlights" },
          { value: "Reinhard", label: "Reinhard", detail: "Flatter HDR response" },
          { value: "Linear", label: "Linear", detail: "Raw linear output" },
        ]}
        onchange={(v) => {
          toneMapping = v as string;
          saveGraphicsPreferences();
        }}
      />
    </div>
    <SliderField
      caption="Global Environment Reflection Intensity"
      bind:value={envMapIntensity}
      min={0.0}
      max={3.0}
      step={0.1}
      defaultValue={1.0}
      valueText={envMapIntensity.toFixed(1)}
      oncommit={saveGraphicsPreferences}
    />
    <label style="display:flex; align-items:center; gap:8px;">
      <input type="checkbox" bind:checked={udimMipmaps} onchange={saveGraphicsPreferences} /> UDIM Atlas Mipmaps
    </label>
  </div>

  <div class="settings-group">
    <h3>Materials</h3>
    <div style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Glass Materials
      <Dropdown
        ariaLabel="Glass Materials"
        value={transmissionMode}
        options={[
          {
            value: "screen-space",
            label: "Screen-space",
            detail: "Refraction and transparency (default)",
          },
          { value: "opaque", label: "Opaque", detail: "Render glass as opaque; faster" },
        ]}
        onchange={(v) => {
          transmissionMode = v as string;
          saveGraphicsPreferences();
        }}
      />
    </div>
    <SliderField
      caption="Glass Thickness"
      bind:value={transmissionThickness}
      min={0}
      max={1}
      step={0.05}
      defaultValue={0.5}
      valueText={transmissionThickness.toFixed(2)}
      oncommit={saveGraphicsPreferences}
    />
    <SliderField
      caption="Transmission Quality"
      bind:value={transmissionQuality}
      min={0.25}
      max={1}
      step={0.05}
      defaultValue={1.0}
      valueText={`${Math.round(transmissionQuality * 100)}%`}
      oncommit={saveGraphicsPreferences}
    />
    <SliderField
      caption="Normal Map Strength"
      bind:value={normalMapStrength}
      min={0}
      max={2}
      step={0.1}
      defaultValue={1.0}
      valueText={normalMapStrength.toFixed(1)}
      oncommit={saveGraphicsPreferences}
    />
    <label style="display:flex; align-items:center; gap:8px;">
      <input type="checkbox" bind:checked={normalMapFlipGreen} onchange={saveGraphicsPreferences} /> Flip Normal
      Map Green (DirectX)
    </label>
    <SliderField
      caption="Clearcoat Scale"
      bind:value={clearcoatScale}
      min={0}
      max={2}
      step={0.1}
      defaultValue={1.0}
      valueText={clearcoatScale.toFixed(1)}
      oncommit={saveGraphicsPreferences}
    />
    <SliderField
      caption="Clearcoat Roughness Scale"
      bind:value={clearcoatRoughnessScale}
      min={0}
      max={2}
      step={0.1}
      defaultValue={1.0}
      valueText={clearcoatRoughnessScale.toFixed(1)}
      oncommit={saveGraphicsPreferences}
    />
    <SliderField
      caption="Roughness Scale"
      bind:value={roughnessScale}
      min={0}
      max={2}
      step={0.1}
      defaultValue={1.0}
      valueText={roughnessScale.toFixed(1)}
      oncommit={saveGraphicsPreferences}
    />
    <SliderField
      caption="Metalness Scale"
      bind:value={metalnessScale}
      min={0}
      max={2}
      step={0.1}
      defaultValue={1.0}
      valueText={metalnessScale.toFixed(1)}
      oncommit={saveGraphicsPreferences}
    />
  </div>

  <div class="settings-group" id="compat-group">
    <h3>Compatibility</h3>
    <div style="display:flex; flex-direction:column; align-items:flex-start; gap:4px; width:100%;">
      Hardware compositing
      <Dropdown
        ariaLabel="Hardware compositing"
        value={compatMode}
        options={compatOptions}
        disabled={compatState.report === null || !compatApplies}
        onchange={(v) => void onCompatChange(v as string)}
      />
    </div>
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
