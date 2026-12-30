import * as THREE from "three";
import { loadOrchestrator } from "#lib/state/loadOrchestrator.svelte.js";
import { stageState } from "#lib/stage/stageState.svelte.js";
import {
  renderState,
  clearRenderCaches,
  getStageCameras,
  getStageLights,
  releaseTextureAttaches,
  toPlayheadOffset,
} from "#lib/render/renderState.svelte.js";
import { disposeScene } from "#lib/render/sceneBuilder.js";
import { upAxisRotation } from "#lib/stage/upAxis.js";
import { onNextDraw, requestShadowUpdate } from "#lib/three/shadowMapUpdate.js";
import { viewerSettings } from "#lib/state/viewerSettings.svelte.js";
import type { RendererKit } from "#lib/three/RendererKit.svelte.js";
import { shadowNormalBias, syncGraphicsSettings } from "./graphicsSettings.js";
import { disposeAudioManager, getAudioManager, setupAudio } from "./sceneAudio.js";

export function resetLoadedScene(viewer: RendererKit, options: { keepCaches?: boolean } = {}) {
  // The cleared viewport must be drawn even if the next load never arrives.
  requestShadowUpdate();
  // No source of the dropped scene may keep sounding.
  disposeAudioManager();
  if (viewer.loadedGroup && viewer.scene) {
    viewer.scene.remove(viewer.loadedGroup);
    disposeScene(viewer.loadedGroup);
    viewer.loadedGroup = null;
  }
  // A reset drops the whole scene, so the selection visuals must not
  // outlive it: the helper's box would otherwise freeze over whatever
  // subtree was disposed. A rebuild re-binds both in integrateScene.
  viewer.selectedNode = null;
  if (viewer.selectionHelper) viewer.selectionHelper.visible = false;
  if (viewer.selectionHelpers) for (const h of viewer.selectionHelpers) h.visible = false;
  viewer.selectionNodes = [];
  // The only images, atlases and MaterialX documents the caches hold belong
  // to the stage just dropped: a stage closed with no reload after it would
  // keep them for the session. A same-stage structural rebuild passes
  // keepCaches so the stage's decoded data survives the fallback rebuild.
  if (!options.keepCaches) clearRenderCaches();
  // The timeline bar reads these: left set, it would hang over the empty
  // view after a close and over the next stage for the whole load.
  viewer.hasAnimation = false;
  viewer.animationDuration = 0;
  viewer.animationProgress = 0;
  // The closed stage's light prims go with it: the next load fetches its own.
  viewer.stageLights = [];
  // Same for its cameras: a closed stage must not answer the look-through
  // picker with prims that are gone.
  viewer.stageCameras = [];
}

export function applyCameraView(
  viewer: RendererKit,
  view: { position: number[]; target: number[]; fov: number } | null,
): void {
  if (!view || !viewer.camera || !viewer.controls) return;
  viewer.camera.position.fromArray(view.position);
  viewer.controls.target.fromArray(view.target);
  viewer.fov = view.fov;
  viewer.camera.fov = view.fov;
  viewer.camera.updateProjectionMatrix();
  viewer.controls.update();
  viewer.resetOrbitPivotToTarget();
}

// Camera fit / grid / light framing for the rust scene (no skinned
// meshes, no USD cameras).
export function integrateScene(viewer: RendererKit, group: THREE.Group) {
  viewer.loadedGroup = group;
  // New geometry in the scene: the shadow map still holds the old casters.
  requestShadowUpdate();
  // A rebuild replaces every node: re-bind the selection to the new subtree
  // or the gizmo and selection box would track a detached node (the old
  // pre-rebind bug where clicking the tree row "fixed" them).
  const selected = stageState.selectedPath;
  viewer.selectedNode = selected ? (group.getObjectByName(selected) ?? null) : null;
  // Stand Z-up stages upright (rotation must land before the fit below).
  group.rotation.x = upAxisRotation(stageState.stageInfo?.up_axis ?? "Y");
  let tris = 0;
  group.traverse((obj) => {
    if ((obj as any).isInstancedMesh) {
      const instanced = obj as THREE.InstancedMesh;
      tris += instanced.count * ((instanced.geometry?.index?.count ?? 0) / 3);
    } else if (obj instanceof THREE.Mesh && obj.geometry?.index) {
      tris += obj.geometry.index.count / 3;
    }
  });
  viewer.triangleCount = Math.floor(tris);
  viewer.usdCameras = [];
  viewer.activeCameraIndex = -1;
  if (viewer.boxHelper) {
    viewer.scene!.remove(viewer.boxHelper);
    viewer.boxHelper.dispose();
  }
  viewer.sceneBox = new THREE.Box3();
  viewer.boxHelper = new THREE.Box3Helper(viewer.sceneBox, new THREE.Color(0xffff00));
  viewer.boxHelper.visible = viewer.showBoundingBox;
  viewer.scene!.add(viewer.boxHelper);

  // Task 6: the rust timeline is driven by stage time codes — the slider
  // and progress readout are 0-based offsets from start_time_code.
  viewer.hasAnimation = renderState.hasAnimated;
  const info = stageState.stageInfo;
  viewer.animationDuration = (info?.end_time_code ?? 0) - (info?.start_time_code ?? 0);
  viewer.animationProgress = toPlayheadOffset(
    renderState.time ?? info?.start_time_code ?? 0,
    info?.start_time_code ?? 0,
  );

  viewer.sceneBox.setFromObject(group, true);
  let size = viewer.sceneBox.getSize(new THREE.Vector3()).length();
  const center = viewer.sceneBox.getCenter(new THREE.Vector3());
  if (size === 0 || !isFinite(size)) size = 10;

  viewer.controls.reset();
  group.position.x -= center.x;
  group.position.y -= center.y;
  group.position.z -= center.z;

  viewer.camera.position.set(size / 2.0, size / 5.0, size);
  viewer.camera.near = Math.max(0.01, size / 100);
  viewer.camera.far = size * 100;
  viewer.camera.updateProjectionMatrix();
  viewer.controls.target.set(0, 0, 0);
  viewer.controls.update();
  viewer.controls.saveState();

  // A bridge-pinned view outlives the reframe: an agent's screenshots stay
  // comparable across rebuilds. Only position and target are pinned; fov is
  // a viewer setting that already survives.
  if (viewer.pinnedCamera) {
    viewer.camera.position.copy(viewer.pinnedCamera.position);
    viewer.controls.target.copy(viewer.pinnedCamera.target);
    viewer.controls.update();
    // Deliberately not saveState: the controls baseline must stay the
    // automatic framing, or controls.reset() (Reset View) restores the pin.
  }
  // Orbit pivot follows the settled camera target after framing.
  viewer.resetOrbitPivotToTarget?.();

  if (viewer.gridHelper) {
    viewer.scene!.remove(viewer.gridHelper);
    viewer.gridHelper.dispose();
  }
  const gridSize = Math.max(10, Math.pow(10, Math.ceil(Math.log10(size * 2))));
  viewer.gridHelper = new THREE.GridHelper(gridSize, 100, 0x888888, 0x444444);
  viewer.gridHelper.visible = viewer.showGrid;
  viewer.scene!.add(viewer.gridHelper);

  viewer.sceneCenter = center;
  viewer.sceneSize = size;

  if (viewer.dirLight) {
    const d = size * 1.2;
    viewer.dirLight.shadow.camera.left = -d;
    viewer.dirLight.shadow.camera.right = d;
    viewer.dirLight.shadow.camera.top = d;
    viewer.dirLight.shadow.camera.bottom = -d;
    viewer.dirLight.shadow.camera.near = 0.1;
    viewer.dirLight.shadow.camera.far = size * 4;
    viewer.dirLight.shadow.camera.updateProjectionMatrix();
    viewer.dirLight.shadow.normalBias =
      shadowNormalBias(d, viewer.dirLight.shadow.mapSize.width) * viewerSettings.shadowBiasScale;
  }

  viewer.scene!.add(group);
  setupAudio(viewer, group);
  // The load's texture attaches hold until the scene is presented: open them
  // after the next drawn frame so the fallback materials are the first frame
  // on screen. A tick throttled before the draw presents nothing.
  onNextDraw(() => releaseTextureAttaches(group));

  // F4/F5: one light and camera fetch per load, whatever the lighting
  // source: "auto" needs the list to decide, so fetching per mode would only
  // duplicate this site. The builder reacts to the write through the
  // viewport's effect.
  void refreshStageLightsAndCameras(viewer);
}

async function refreshStageLightsAndCameras(viewer: RendererKit): Promise<void> {
  const stageId = stageState.activeStageId;
  if (!stageId) return;
  // Each fetch lands independently: one failing read leaves the other update
  // intact and never rejects a non-rebuild refresh.
  const lights = getStageLights(stageId).then(
    (value) => {
      if (stageState.activeStageId === stageId) viewer.stageLights = value;
    },
    () => {},
  );
  const cameras = getStageCameras(stageId).then(
    (value) => {
      if (stageState.activeStageId === stageId) viewer.stageCameras = value;
    },
    () => {},
  );
  await Promise.all([lights, cameras]);
}

let progressLoadToken = 0;

async function runSceneLoad(
  viewer: RendererKit,
  options: { keepCaches?: boolean; time?: number } = {},
): Promise<boolean> {
  if (!viewer.scene) return false;
  const progressToken = ++progressLoadToken;
  // New stage/tab enter: the default reset drops the previous stage's caches.
  resetLoadedScene(viewer, options);
  viewer.animationProgress = 0;
  // The backend stream ends at 45 %: the upper half is this build.
  loadOrchestrator.loadingProgress = { stage: "Fetching Scene Manifest", percent: 50 };
  // The scene is ready while textures stream: keep their progress visible
  // past integration until the tracker clears it (or the load never handed
  // off, in which case the bar must still clear).
  let textureHandoff = false;
  let finished = false;
  let integrated = false;
  try {
    const group = await renderState.loadRenderScene(
      options.time ?? stageState.stageInfo?.start_time_code ?? 0,
      loadOrchestrator.dependencies ?? {},
      (stage, percent) => (loadOrchestrator.loadingProgress = { stage, percent }),
      (progress) => {
        if (progressToken !== progressLoadToken) return;
        if (progress === null) {
          loadOrchestrator.loadingProgress = null;
          return;
        }
        textureHandoff = true;
        loadOrchestrator.loadingProgress = {
          stage: `Loading Textures ${progress.done}/${progress.total}`,
          percent: 95 + Math.floor((5 * progress.done) / progress.total),
        };
      },
    );
    if (group) {
      integrateScene(viewer, group);
      integrated = true;
    } else if (renderState.status === "error") {
      loadOrchestrator.openErrorModal("Error Rendering USD:\n\n" + renderState.error);
    }
    finished = true;
  } finally {
    if (progressToken === progressLoadToken && (!finished || !textureHandoff)) {
      loadOrchestrator.loadingProgress = null;
    }
  }
  return integrated;
}

export async function loadRustScene(viewer: RendererKit): Promise<void> {
  await runSceneLoad(viewer);
}

// An edit landed: renderState re-fetches the affected prims' transforms
// and geometry IN PLACE (one manifest + one batched geometry fetch, same
// generation guards as playback). Structural changes (variant swaps
// adding/removing children) still fall back to the full rebuild. True means
// the scene was rebuilt, so a caller can tell a refresh from a no-op.
export async function refreshSceneAfterEdit(viewer: RendererKit, paths: string[]): Promise<boolean> {
  if (!viewer.scene) return false;
  let needsRebuild = true;
  try {
    needsRebuild = paths.length > 0 ? await renderState.refreshAfterEdit(paths) : true;
  } catch (e) {
    console.warn("usdbee: edit refresh failed; rebuilding the scene:", e);
  }
  if (!needsRebuild) {
    // A material/edit refresh can swap materials in place: re-apply the live
    // graphics settings (wireframe, env, transmission clamp, scales,
    // anisotropy) before returning, since the reactive sync did not rerun.
    syncGraphicsSettings(viewer);
    // An in-place edit can change the stage's audio prims: reload the
    // manager's sources without rebuilding the scene.
    getAudioManager()?.setSources(renderState.audioSources);
    // A material/edit refresh can change stage lights or cameras without a
    // structural rebuild: refetch them so Viewport's light-sync effect and
    // the look-through picker see the new stage answer.
    await refreshStageLightsAndCameras(viewer);
    return false;
  }
  // A full rebuild re-frames the scene: keep a free-camera view across it.
  // A pinned or look-through camera owns the view, so integrateScene's
  // reapplication of pinnedCamera must win instead.
  const view =
    viewer.camera && viewer.controls && !viewer.pinnedCamera
      ? {
          position: viewer.camera.position.clone(),
          target: viewer.controls.target.clone(),
          fov: viewer.camera.fov,
        }
      : null;
  // A same-stage structural fallback rebuild reuses the stage's decoded
  // textures, UDIM atlases and parsed MaterialX documents; routing through
  // the load path surfaces failures in the error modal.
  const rebuilt = await runSceneLoad(viewer, {
    keepCaches: true,
    time: renderState.time ?? 0,
  });
  if (!rebuilt) return false;
  if (view && viewer.camera && viewer.controls && !viewer.pinnedCamera) {
    viewer.camera.position.copy(view.position);
    viewer.controls.target.copy(view.target);
    viewer.camera.fov = view.fov;
    viewer.camera.updateProjectionMatrix();
    viewer.controls.update();
    // Only empty selections lack the Viewport latch effect that sets the selection pivot.
    if (!stageState.selectedPath) viewer.resetOrbitPivotToTarget?.();
  }
  return true;
}
