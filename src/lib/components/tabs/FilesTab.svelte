<script lang="ts">
  import * as THREE from "three";
  import DependenciesTab from "#lib/components/DependenciesTab.svelte";
  import { filteredDependencies, loadOrchestrator } from "#lib/state/loadOrchestrator.svelte.js";
  import type { RendererKit } from "#lib/three/RendererKit.svelte.js";
  import { requestShadowUpdate } from "#lib/three/shadowMapUpdate.js";

  let { viewer }: { viewer: RendererKit } = $props();

  function replaceWithColor(path: string, event: Event) {
    if (!loadOrchestrator.dependencies) return;
    const input = event.target as HTMLInputElement;
    const color = input.value;

    loadOrchestrator.dependencies[path] = {
      ...loadOrchestrator.dependencies[path],
      resolved: true,
      fallback_color: color,
    };

    if (viewer.loadedGroup) {
      const threeColor = new THREE.Color(color);
      const searchName = path.split(/[\\/]/).pop()?.split(".")[0]?.toLowerCase() || "";

      viewer.loadedGroup.traverse((child: any) => {
        if (child.isMesh && child.material) {
          const mats = Array.isArray(child.material) ? child.material : [child.material];
          for (const mat of mats) {
            if (searchName !== "" && mat.name && mat.name.toLowerCase().includes(searchName)) {
              mat.color = threeColor;
              mat.needsUpdate = true;
            }
          }
        }
      });
      requestShadowUpdate();
    }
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
