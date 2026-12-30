<script lang="ts">
  import * as THREE from "three";
  import PrimTree from "#lib/components/stage/PrimTree.svelte";
  import PropertyInspector from "#lib/components/stage/PropertyInspector.svelte";
  import { blurAfterMouseActivation } from "#lib/components/focus.js";
  import { bindSelectionBox } from "#lib/render/sceneIntegration.js";
  import { gizmoPolicy, toggleGizmoSnap, toggleGizmoSpace } from "#lib/render/gizmoCommit.svelte.js";
  import type { RendererKit } from "#lib/three/RendererKit.svelte.js";

  let { viewer }: { viewer: RendererKit } = $props();

  // Rust-path objects are named by their exact prim path.
  function highlightPrimObject(path: string) {
    if (!viewer.loadedGroup || !viewer.scene || !path) return;
    let found: THREE.Object3D | null = null;
    viewer.loadedGroup.traverse((o) => {
      if (!found && o.name === path) found = o;
    });
    if (found) updateSelection(found);
  }

  function updateSelection(node: any) {
    if (!viewer.scene) return;
    bindSelectionBox(viewer, node ?? null);
  }
</script>

<div class="scene-split">
  <div class="gizmo-quick-bar" role="group" aria-label="Gizmo quick settings">
    <div class="gizmo-axis-segments" role="radiogroup" aria-label="Gizmo axes" data-testid="gizmo-axis-space">
      <button
        type="button"
        class:active={gizmoPolicy.space === "world"}
        role="radio"
        aria-checked={gizmoPolicy.space === "world"}
        title="World axes"
        onclick={(event) => {
          blurAfterMouseActivation(event);
          if (gizmoPolicy.space !== "world") toggleGizmoSpace();
        }}>World</button
      >
      <button
        type="button"
        class:active={gizmoPolicy.space === "local"}
        role="radio"
        aria-checked={gizmoPolicy.space === "local"}
        title="Local axes"
        onclick={(event) => {
          blurAfterMouseActivation(event);
          if (gizmoPolicy.space !== "local") toggleGizmoSpace();
        }}>Local</button
      >
    </div>
    <button
      type="button"
      class="gizmo-snap-btn"
      class:on={gizmoPolicy.snapEnabled}
      data-testid="gizmo-snap-toggle"
      aria-pressed={gizmoPolicy.snapEnabled}
      title="Snap gizmo drags to adjustable steps (set step sizes in Settings → Gizmo Snap)"
      onclick={(event) => {
        blurAfterMouseActivation(event);
        toggleGizmoSnap();
      }}>Snap</button
    >
  </div>
  <div class="scene-tree-wrap">
    <PrimTree onHighlight={(node) => highlightPrimObject(node.path)} />
  </div>
  <PropertyInspector />
</div>

<style>
  .scene-split {
    height: 100%;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }

  .scene-tree-wrap {
    flex: 1;
    min-height: 60px;
    display: flex;
    flex-direction: column;
  }

  .gizmo-quick-bar {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 8px;
    flex-shrink: 0;
    border-bottom: 1px solid var(--border-split);
  }

  .gizmo-axis-segments {
    display: flex;
    border: 1px solid var(--control-border);
    border-radius: 4px;
    overflow: hidden;
  }

  .gizmo-axis-segments button,
  .gizmo-snap-btn {
    height: 22px;
    padding: 0 8px;
    font-size: 11px;
    background: var(--control-bg);
    color: var(--text);
    border: none;
    cursor: pointer;
  }

  .gizmo-snap-btn {
    border: 1px solid var(--control-border);
    border-radius: 4px;
  }

  .gizmo-axis-segments button.active,
  .gizmo-snap-btn.on {
    background: var(--accent);
    color: var(--accent-contrast);
    border-color: var(--accent);
  }
</style>
