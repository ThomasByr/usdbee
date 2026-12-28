<script lang="ts">
  import DependenciesTab from "#lib/components/DependenciesTab.svelte";
  import { filteredDependencies, loadOrchestrator } from "#lib/state/loadOrchestrator.svelte.js";
  import type { RendererKit } from "#lib/three/RendererKit.svelte.js";
  import { requestShadowUpdate } from "#lib/three/shadowMapUpdate.js";
  import { applyFallbackColor } from "#lib/render/fallbackColor.js";

  let { viewer }: { viewer: RendererKit } = $props();

  function replaceWithColor(path: string, event: Event) {
    if (!loadOrchestrator.dependencies) return;
    const input = event.target as HTMLInputElement;
    const color = input.value;

    applyFallbackColor(viewer.loadedGroup, loadOrchestrator.dependencies, path, color);
    if (viewer.loadedGroup) requestShadowUpdate();
  }
</script>

<DependenciesTab
  rootFile={loadOrchestrator.rootFile}
  dependencies={loadOrchestrator.dependencies}
  filteredDependencies={filteredDependencies()}
  bind:filterText={loadOrchestrator.filterText}
  openErrorModal={loadOrchestrator.openErrorModal}
  {replaceWithColor}
/>
