<script lang="ts">
  import { onUsdStageChanged } from "#lib/platform/events.js";
  import { onMount, untrack } from "svelte";
  import { loadOrchestrator } from "#lib/state/loadOrchestrator.svelte.js";
  import { tabsState } from "#lib/state/tabsState.svelte.js";
  import { recentFiles } from "#lib/state/recentFiles.svelte.js";
  import { stageState } from "#lib/stage/stageState.svelte.js";
  import { renderState, snapToTimeCodes, toAbsoluteTime } from "#lib/render/renderState.svelte.js";
  import { applyTimelineTime, setScrubbing } from "#lib/render/timeMath.js";
  import {
    clearSceneLights,
    disposeAudioManager,
    integrateScene,
    loadRustScene,
    installPlaybackDriver,
    refreshSceneAfterEdit,
    resetLoadedScene,
    sceneLightsActive,
    syncAudio,
    syncGraphicsSettings,
    syncLightRig,
    syncSceneLights,
    syncStageSelectionBoxes,
  } from "#lib/render/sceneIntegration.js";
  import {
    disposeGizmo,
    focusCameraOnGizmo,
    gateCommitStageRefresh,
    getGizmoGate,
    getGizmoMessage,
    gizmoPolicy,
    initGizmo,
    setGizmoPrototypeContext,
  } from "#lib/render/gizmoCommit.svelte.js";
  import {
    FOCUS_EYE_FADE_MS,
    createFocusEyeActivity,
    gizmoEyeScreenPosition,
    isFocusEyeAwake,
    stepFocusEyeActivity,
  } from "#lib/render/gizmoFocusEye.js";
  import { findPrototypeContext, representativeRenderPath } from "#lib/render/prototypeGizmo.js";
  import {
    computeOrbitPivotCenter,
    isOrbitPivotAtGizmo,
    stepOrbitPivotLock,
  } from "#lib/render/orbitTarget.js";
  import { snapFieldValues } from "#lib/render/gizmoSettings.js";
  import { getSceneManifest } from "#lib/platform/commands.js";
  import { createSurfaceTintApplier } from "#lib/render/hoverHighlight.js";
  import {
    firstPickableIntersection,
    isPickReleaseClick,
    isSelectionModifierHeld,
    pickStillCurrent,
    pointerToNdc,
    targetForRenderPath,
  } from "#lib/render/viewportPicking.js";
  import { applyCameraView } from "#lib/render/sceneLoad.js";
  import type { GizmoMode } from "#lib/render/xformOps.js";
  import type { PrimNode, RenderNode } from "#lib/stage/types.js";
  import type { RendererKit } from "#lib/three/RendererKit.svelte.js";
  import { requestShadowUpdate } from "#lib/three/shadowMapUpdate.js";
  import { controlsState } from "#lib/state/controlsState.svelte.js";
  import { viewerSettings } from "#lib/state/viewerSettings.svelte.js";
  import { consumeLaunchOptions } from "#lib/commands/launch.js";
  import { setBridgeViewer } from "#lib/commands/viewerRef.js";
  import { formatTimeline, formatTimelineEnd, playbackState } from "#lib/state/playbackState.svelte.js";
  import * as THREE from "three";
  import Toolbar from "./Toolbar.svelte";
  import AudioVolumeControl from "./AudioVolumeControl.svelte";
  import { blurAfterMouseActivation, blurAfterPointerDrag } from "./focus.js";
  import Icon from "./icons/Icon.svelte";
  import CameraNotice from "./CameraNotice.svelte";
  import CompatNotice from "./CompatNotice.svelte";

  // The page owns the RendererKit instance and the sidebar-facing bindings
  // (SettingsTab / RenderingTab / ExportModal read it); the viewport wires
  // the canvas, the gizmo and the scene pipeline onto it.
  let {
    viewer,
    lightAzimuth,
    lightElevation,
    gizmoMode = $bindable(),
    onOpenSettings,
    onOpenRenderingSettings,
  }: {
    viewer: RendererKit;
    lightAzimuth: number;
    lightElevation: number;
    gizmoMode: GizmoMode;
    onOpenSettings?: () => void;
    onOpenRenderingSettings?: () => void;
  } = $props();

  let canvas: HTMLCanvasElement;

  let focusEyeRevealed = $state(false);
  let pivotOnGizmoUi = $state(false);
  let focusEyeX = $state(0);
  let focusEyeY = $state(0);
  let focusEyeHoveringIcon = false;

  let manifestCache = $state<RenderNode[] | null>(null);
  let manifestCacheStage = $state<number | null>(null);
  let manifestCacheTreeRef = $state<PrimNode[] | null>(null);

  function getCachedManifest(): RenderNode[] | null {
    return manifestCache &&
      manifestCacheStage === stageState.activeStageId &&
      manifestCacheTreeRef === stageState.tree
      ? manifestCache
      : null;
  }

  const gizmoGate = $derived(getGizmoGate());
  const gizmoMessage = $derived(getGizmoMessage());

  $effect(() => {
    const kit = gizmoPolicy.kit;
    if (!kit) return;
    kit.applySettings({ space: gizmoPolicy.space, ...snapFieldValues(gizmoPolicy) });
  });

  // Review fix (playhead units): the timeline works in 0..(end-start)
  // offsets; this is the boundary to the absolute USD time codes that
  // setStageTime speaks. (The page keeps its own copy for export ranges.)
  function startTimeCode(): number {
    return stageState.stageInfo?.start_time_code ?? 0;
  }

  // Mouse clicks must not leave focus on the play button (Space = camera-up
  // would double-act); keyboard activation keeps it (focus.ts rationale).
  function togglePlay(event: MouseEvent): void {
    blurAfterMouseActivation(event);
    viewer.isPlayingAnim = !viewer.isPlayingAnim;
  }

  // The backend reports 24 when a stage has no authored rate.
  const timeCodesPerSecond = $derived(stageState.stageInfo?.time_codes_per_second ?? 0);

  // Fixed-width label: padding the current text to the end text's length
  // (monospace font) keeps the timeline bar from hopping when the frame
  // count changes digit count mid-playback.
  const timelineEnd = $derived(
    formatTimelineEnd(
      viewer.animationDuration,
      startTimeCode(),
      timeCodesPerSecond,
      playbackState.timelineUnits,
    ),
  );
  const timelineCurrent = $derived(
    formatTimeline(
      (viewer.frozenProgress ?? viewer.animationProgress) + startTimeCode(),
      timeCodesPerSecond,
      playbackState.timelineUnits,
    ).padStart(timelineEnd.length),
  );

  $effect(() => {
    if (!viewer.scene) return;
    viewer.scene.background = new THREE.Color(viewer.backgroundColor);
    requestShadowUpdate();
  });

  $effect(() => {
    if (viewer.gridHelper && viewer.gridHelper.visible !== viewer.showGrid) {
      viewer.gridHelper.visible = viewer.showGrid;
      requestShadowUpdate();
    }
  });

  $effect(() => {
    if (viewer.boxHelper && viewer.boxHelper.visible !== viewer.showBoundingBox) {
      viewer.boxHelper.visible = viewer.showBoundingBox;
      requestShadowUpdate();
    }
  });

  // The bar mirrors the stage time, not just the playback driver's ticks: a
  // palette, CLI or MCP set_time writes the time without ticking the driver,
  // and the slider and readout stayed put. The driver still owns the
  // continuous value between writes, so a held pose keeps the bar moving.
  $effect(() => {
    const time = renderState.time;
    if (time !== null) {
      applyTimelineTime(viewer, time, startTimeCode(), syncAudio);
    }
  });

  // The graphics-sync bodies live in sceneIntegration.ts; the reads inside
  // them are still tracked because they run synchronously within these
  // effects. syncGraphicsSettings snapshots every per-material knob at its
  // top, before its scene guards, so this effect subscribes to those knobs
  // even when the scene is empty and the next load picks up live values.
  $effect(() => {
    syncGraphicsSettings(viewer);
  });

  // F4: the lighting source picks between the studio rig and the stage's own
  // lights. Every read here is tracked, so a settings change (or a new light
  // fetch) re-lights the viewport without reopening the stage.
  $effect(() => {
    if (sceneLightsActive(viewerSettings.lightingSource, viewer.stageLights)) {
      syncSceneLights(viewer, viewer.stageLights, viewerSettings);
    } else {
      clearSceneLights(viewer);
      syncLightRig(viewer, lightAzimuth, lightElevation);
    }
  });

  $effect(() => {
    const mLeft = controlsState.mouseButtonLeft;
    const mMiddle = controlsState.mouseButtonMiddle;
    const mRight = controlsState.mouseButtonRight;
    const speed = controlsState.rotSpeedFactor;

    if (viewer.controls) {
      const MOUSE_MAPPING: Record<string, number> = {
        rotate: THREE.MOUSE.ROTATE,
        pan: THREE.MOUSE.PAN,
        zoom: THREE.MOUSE.DOLLY,
      };
      viewer.controls.rotateSpeed = speed;
      viewer.controls.mouseButtons = {
        LEFT: MOUSE_MAPPING[mLeft] || THREE.MOUSE.ROTATE,
        MIDDLE: MOUSE_MAPPING[mMiddle] || THREE.MOUSE.DOLLY,
        RIGHT: MOUSE_MAPPING[mRight] || THREE.MOUSE.PAN,
      };
    }
  });

  $effect(() => {
    if (viewer.camera && viewer.fov) {
      if (viewer.camera.fov !== viewer.fov) {
        viewer.camera.fov = viewer.fov;
        viewer.camera.updateProjectionMatrix();
        requestShadowUpdate();
      }
    }
  });

  $effect(() => {
    const stageId = stageState.activeStageId;
    const treeRef = stageState.tree;
    if (!stageId) {
      manifestCache = null;
      manifestCacheStage = null;
      manifestCacheTreeRef = null;
      return;
    }
    if (manifestCache && manifestCacheStage === stageId && manifestCacheTreeRef === treeRef) return;
    let alive = true;
    void getSceneManifest(
      stageId,
      untrack(() => renderState.time ?? 0),
    )
      .then((manifest) => {
        if (!alive) return;
        manifestCache = manifest;
        manifestCacheStage = stageId;
        manifestCacheTreeRef = treeRef;
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  });

  $effect(() => {
    const selectedPath = stageState.selectedPath;
    const selectedPaths = [...stageState.selectedPaths];
    void stageState.activeStageId;
    void stageState.tree;
    void viewer.loadedGroup;
    const paths = selectedPaths.length > 0 ? selectedPaths : selectedPath ? [selectedPath] : [];
    syncStageSelectionBoxes(viewer, paths, selectedPath, (path) => {
      const m = getCachedManifest();
      const ctx = m ? findPrototypeContext(path, m) : null;
      const renderPath = ctx ? representativeRenderPath(path, ctx) : path;
      return viewer.loadedGroup?.getObjectByName(renderPath) ?? null;
    });
  });

  $effect(() => {
    const path = stageState.selectedPath;
    const m = getCachedManifest();
    setGizmoPrototypeContext(path, m && path ? findPrototypeContext(path, m) : null);
  });

  // Latch orbit pivot once per selection/scene change; animated poses and
  // deselect never move it afterwards.
  $effect(() => {
    const paths =
      stageState.selectedPaths.length > 0
        ? [...stageState.selectedPaths]
        : stageState.selectedPath
          ? [stageState.selectedPath]
          : [];
    void stageState.activeStageId;
    const group = viewer.loadedGroup;
    if (paths.length === 0 || !group) return;
    const nodes: THREE.Object3D[] = [];
    for (const p of paths) {
      const obj = group.getObjectByName(p) ?? (p === stageState.selectedPath ? viewer.selectedNode : null);
      if (obj) nodes.push(obj);
    }
    const center = computeOrbitPivotCenter(nodes, new THREE.Vector3());
    if (center) viewer.setOrbitPivotCenter(center);
  });

  $effect(() => {
    viewer.orbitBlockedProvider = () =>
      (gizmoPolicy.kit?.controls.dragging ?? false) || (gizmoPolicy.kit?.isHoveringAxis ?? false);
    return () => {
      viewer.orbitBlockedProvider = null;
    };
  });

  $effect(() => {
    const kitRenderer = viewer.renderer;
    if (!kitRenderer) return;
    const canvasEl = kitRenderer.domElement;
    const raycaster = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    const applier = createSurfaceTintApplier();
    const prevCursor = canvasEl.style.cursor;
    let downX = 0;
    let downY = 0;
    let downButton = -1;
    let downOverGizmo = false;
    let downModifierHeld = false;
    let downShift = false;
    let pickSeq = 0;
    let hoverRaf = 0;
    let hoverX = 0;
    let hoverY = 0;
    let pointerInside = false;
    let armed = false;

    const overGizmoOrDragging = () =>
      (gizmoPolicy.kit?.controls.dragging ?? false) || (gizmoPolicy.kit?.isHoveringAxis ?? false);

    const clearHoverNow = () => {
      armed = false;
      if (hoverRaf !== 0) {
        cancelAnimationFrame(hoverRaf);
        hoverRaf = 0;
      }
      if (applier.clear()) requestShadowUpdate();
      canvasEl.style.cursor = prevCursor;
    };

    const runHover = () => {
      hoverRaf = 0;
      if (!armed || !pointerInside) {
        clearHoverNow();
        return;
      }
      if (overGizmoOrDragging()) {
        if (applier.clear()) requestShadowUpdate();
        return;
      }
      const loadedGroup = viewer.loadedGroup;
      const camera = viewer.camera;
      const manifest = getCachedManifest();
      if (!loadedGroup || !camera || !manifest) {
        if (applier.clear()) requestShadowUpdate();
        return;
      }
      const [nx, ny] = pointerToNdc(hoverX, hoverY, canvasEl.getBoundingClientRect());
      ndc.set(nx, ny);
      raycaster.setFromCamera(ndc, camera);
      const first = firstPickableIntersection(
        raycaster.intersectObjects(loadedGroup.children, true),
        loadedGroup,
      );
      const target = first ? targetForRenderPath(first.renderPath, manifest, true, first.instanceId) : null;
      const node = target ? (loadedGroup.getObjectByName(target.path) ?? null) : null;
      if (applier.apply(node)) requestShadowUpdate();
    };

    const onPointerMove = (e: PointerEvent) => {
      hoverX = e.clientX;
      hoverY = e.clientY;
      pointerInside = true;
      const held = isSelectionModifierHeld(e, controlsState.selectionModifier);
      armed = held;
      canvasEl.style.cursor = held ? "crosshair" : prevCursor;
      if (!held) {
        if (applier.clear()) requestShadowUpdate();
        return;
      }
      if (hoverRaf === 0) hoverRaf = requestAnimationFrame(runHover);
    };

    const onPointerLeave = () => {
      pointerInside = false;
      clearHoverNow();
    };

    const onKeyChange = (e: KeyboardEvent) => {
      const held = isSelectionModifierHeld(e, controlsState.selectionModifier);
      if (!held && armed) {
        clearHoverNow();
      } else if (held && !armed && pointerInside) {
        armed = true;
        canvasEl.style.cursor = "crosshair";
        if (hoverRaf === 0) hoverRaf = requestAnimationFrame(runHover);
      }
    };

    const onWindowBlur = () => {
      pointerInside = false;
      downButton = -1;
      downOverGizmo = false;
      downModifierHeld = false;
      downShift = false;
      clearHoverNow();
    };

    const onPointerDown = (e: PointerEvent) => {
      downX = e.clientX;
      downY = e.clientY;
      downButton = e.button;
      downOverGizmo = overGizmoOrDragging();
      downModifierHeld = isSelectionModifierHeld(e, controlsState.selectionModifier);
      downShift = e.shiftKey;
    };

    async function runPick(clientX: number, clientY: number, seq: number, additive = false) {
      const stageId = stageState.activeStageId;
      const selectionAtStart = stageState.selectedPath;
      const loadedGroup = viewer.loadedGroup;
      const camera = viewer.camera;
      if (!stageId || !loadedGroup || !camera) return;
      const [nx, ny] = pointerToNdc(clientX, clientY, canvasEl.getBoundingClientRect());
      ndc.set(nx, ny);
      raycaster.setFromCamera(ndc, camera);
      const first = firstPickableIntersection(
        raycaster.intersectObjects(loadedGroup.children, true),
        loadedGroup,
      );
      const cached = getCachedManifest();
      const manifest = cached ?? (await getSceneManifest(stageId, renderState.time ?? 0).catch(() => null));
      if (
        !pickStillCurrent(
          seq,
          pickSeq,
          stageId,
          stageState.activeStageId,
          selectionAtStart,
          stageState.selectedPath,
        )
      ) {
        return;
      }
      if (!manifest) return;
      const target = first ? targetForRenderPath(first.renderPath, manifest, true, first.instanceId) : null;
      if (!target) {
        stageState.deselectPrim();
        return;
      }
      if (additive) {
        await stageState.toggleSelectPrim(target.path);
      } else {
        await stageState.selectPrim(target.path);
      }
    }

    const onPointerUp = (e: PointerEvent) => {
      const validClick = isPickReleaseClick({
        downX,
        downY,
        upX: e.clientX,
        upY: e.clientY,
        button: downButton,
        overGizmoAtDown: downOverGizmo,
        overGizmoAtUp: overGizmoOrDragging(),
        modifierHeldAtDown: downModifierHeld,
        modifierHeldAtUp: isSelectionModifierHeld(e, controlsState.selectionModifier),
      });
      const additive = downShift && e.shiftKey;
      downButton = -1;
      downOverGizmo = false;
      downShift = false;
      if (!validClick) return;
      const seq = ++pickSeq;
      void runPick(e.clientX, e.clientY, seq, additive);
    };

    canvasEl.addEventListener("pointermove", onPointerMove);
    canvasEl.addEventListener("pointerleave", onPointerLeave);
    canvasEl.addEventListener("pointerdown", onPointerDown);
    canvasEl.addEventListener("pointerup", onPointerUp);
    window.addEventListener("keydown", onKeyChange);
    window.addEventListener("keyup", onKeyChange);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      canvasEl.removeEventListener("pointermove", onPointerMove);
      canvasEl.removeEventListener("pointerleave", onPointerLeave);
      canvasEl.removeEventListener("pointerdown", onPointerDown);
      canvasEl.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("keydown", onKeyChange);
      window.removeEventListener("keyup", onKeyChange);
      window.removeEventListener("blur", onWindowBlur);
      if (hoverRaf !== 0) {
        cancelAnimationFrame(hoverRaf);
        hoverRaf = 0;
      }
      canvasEl.style.cursor = prevCursor;
      if (applier.clear()) requestShadowUpdate();
    };
  });

  onMount(() => {
    const savedFov = localStorage.getItem("cameraFov");
    if (savedFov) {
      viewer.fov = parseFloat(savedFov);
    }

    const savedDamping = localStorage.getItem("cameraDamping");
    if (savedDamping !== null) {
      viewer.enableDamping = savedDamping === "true";
    }

    if (canvas) {
      viewer.init(canvas);
      initGizmo(viewer, () => gizmoMode);
    }

    installPlaybackDriver(viewer);

    // The palette runs the same commands the dev bridge does and has no
    // viewer of its own: publish the live one for the whole mount.
    setBridgeViewer(viewer);

    // CLI files open as tabs and the camera options pin the view; it waits
    // for the viewer above and runs at most once per app start.
    void consumeLaunchOptions();

    // Dev-only MCP bridge. The dynamic import sits behind the same DEV flag
    // the bridge's own gate uses, so a release bundle carries neither.
    let stopBridge: (() => void) | null = null;
    let stopKeepAlive: (() => void) | null = null;
    // The imports land in a promise: an unmount before that must not leave an
    // interval (or a socket) with nothing left to stop it.
    let disposed = false;
    if (import.meta.env.DEV) {
      void import("#lib/dev/mcpBridge.svelte.js").then((bridge) => {
        if (disposed) return;
        stopBridge = bridge.startMcpBridge(viewer);
      });
      // Idle only: playback and loads invoke on their own schedule, which is
      // what the ping exists to imitate. A scrub is a schedule of its own: one
      // pose step per drag step, so the transport is not quiet between them.
      void import("#lib/dev/transportKeepAlive.js").then((keepAlive) => {
        if (disposed) return;
        stopKeepAlive = keepAlive.startTransportKeepAlive({
          isIdle: () =>
            !viewer.isPlayingAnim && renderState.status !== "loading" && !renderState.isTimeStepInFlight,
        });
      });
    }

    // Loading orchestration lives in loadOrchestrator; the viewport-bound
    // steps it can't own are handed back through the sceneIntegration
    // step functions.
    const unlisteners = [
      loadOrchestrator.init({
        resetScene: () => resetLoadedScene(viewer),
        loadScene: () => loadRustScene(viewer),
      }),
      // Stage tabs (Task 11): switching tabs composes the active stage's
      // scene through the same viewport-bound steps; closing the last tab
      // resets to the empty view.
      tabsState.init({
        resetScene: () => resetLoadedScene(viewer),
        // A pin belongs to the tab that set it: a scene composed for a tab
        // enter starts unpinned, then applyCamera restores that tab's view.
        loadScene: () => {
          viewer.pinnedCamera = null;
          return loadRustScene(viewer);
        },
        readCamera: () => {
          if (!viewer.camera || !viewer.controls) return null;
          return {
            position: viewer.camera.position.toArray() as [number, number, number],
            target: viewer.controls.target.toArray() as [number, number, number],
            fov: viewer.fov,
          };
        },
        // A stored view wins over the automatic framing.
        applyCamera: (view) => {
          applyCameraView(viewer, view);
          if (view) requestShadowUpdate();
        },
      }),
      onUsdStageChanged((event) => {
        const payload = event.payload as { stage_id?: number; paths?: string[] } | null;
        if (payload?.stage_id !== stageState.activeStageId) return;
        const paths = (payload?.paths ?? []) as string[];
        // A gizmo commit authors its ops in one transaction, so ONE event
        // arrives per commit. The gate still matters: an ungated refresh
        // mid-commit can rebuild the scene from under the dragged node. The
        // commit refreshes once, when its write is done.
        if (gateCommitStageRefresh(paths)) return;
        void refreshSceneAfterEdit(viewer, paths);
      }),
    ];

    let focusEyeRaf = 0;
    let focusEyeModifierHeld = false;
    let focusEyePointerInViewport = false;
    let focusEyeLastAwakeAt = -Infinity;
    let focusEyeActivity = createFocusEyeActivity(performance.now());
    const onFocusEyeKey = (event: KeyboardEvent) => {
      if (event.key === "Control" || event.key === "Meta") focusEyeModifierHeld = event.type === "keydown";
    };
    const onFocusEyeWindowBlur = () => {
      focusEyeModifierHeld = false;
      focusEyePointerInViewport = false;
    };
    const onFocusEyeEnter = () => {
      focusEyePointerInViewport = true;
    };
    const onFocusEyeLeave = () => {
      focusEyePointerInViewport = false;
    };
    const tickFocusEye = () => {
      const now = performance.now();
      const g = gizmoPolicy.kit;
      const world = g && g.isVisible ? g.anchorWorldPosition : null;
      const atGizmo =
        !!world && !!viewer.camera
          ? isOrbitPivotAtGizmo(viewer.orbitPivotCenter, world, viewer.camera.position.distanceTo(world))
          : false;
      const lockedToGizmo = stepOrbitPivotLock(viewer.orbitPivotOnGizmo, atGizmo);
      if (lockedToGizmo !== viewer.orbitPivotOnGizmo) viewer.setOrbitPivotOnGizmo(lockedToGizmo);
      if (lockedToGizmo !== pivotOnGizmoUi) pivotOnGizmoUi = lockedToGizmo;
      const hoveringGizmo =
        !!g && !!world && focusEyePointerInViewport && (g.isHoveringAxis || g.controls.dragging);
      focusEyeActivity = stepFocusEyeActivity(
        focusEyeActivity,
        {
          hoveringGizmo,
          hoveringIcon: focusEyeHoveringIcon,
          modifierHeld: focusEyeModifierHeld,
        },
        now,
      );
      const cam = viewer.camera;
      let nextAwake = false;
      if (world && cam) {
        const pos = gizmoEyeScreenPosition(world, cam, canvas.clientWidth || 1, canvas.clientHeight || 1);
        const awake = pos.visible && isFocusEyeAwake(focusEyeActivity, now);
        if (awake) focusEyeLastAwakeAt = now;
        nextAwake = awake;
        if (pos.visible && (awake || now - focusEyeLastAwakeAt <= FOCUS_EYE_FADE_MS)) {
          focusEyeX = pos.x;
          focusEyeY = pos.y;
        }
      }
      if (focusEyeRevealed !== nextAwake) focusEyeRevealed = nextAwake;
      focusEyeRaf = requestAnimationFrame(tickFocusEye);
    };
    window.addEventListener("keydown", onFocusEyeKey);
    window.addEventListener("keyup", onFocusEyeKey);
    window.addEventListener("blur", onFocusEyeWindowBlur);
    canvas.addEventListener("pointerenter", onFocusEyeEnter);
    canvas.addEventListener("pointerleave", onFocusEyeLeave);
    focusEyeRaf = requestAnimationFrame(tickFocusEye);

    return () => {
      disposed = true;
      setBridgeViewer(null);
      stopBridge?.();
      stopKeepAlive?.();
      unlisteners.forEach((u) => u.then((f) => f()));
      cancelAnimationFrame(focusEyeRaf);
      window.removeEventListener("keydown", onFocusEyeKey);
      window.removeEventListener("keyup", onFocusEyeKey);
      window.removeEventListener("blur", onFocusEyeWindowBlur);
      canvas.removeEventListener("pointerenter", onFocusEyeEnter);
      canvas.removeEventListener("pointerleave", onFocusEyeLeave);
      disposeGizmo();
      setGizmoPrototypeContext(null, null);
      disposeAudioManager();
      viewer.dispose();
    };
  });
</script>

<section class="viewport">
  <Toolbar
    {viewer}
    bind:gizmoMode
    {gizmoMessage}
    attachable={gizmoGate.attachable}
    disabled={!loadOrchestrator.rootFile}
  />

  <CameraNotice />

  <CompatNotice {onOpenRenderingSettings} />

  <canvas bind:this={canvas} class="webgl-canvas" class:visible={!!loadOrchestrator.rootFile}></canvas>

  <button
    type="button"
    class="gizmo-focus-eye"
    class:revealed={focusEyeRevealed}
    class:pivot-locked={pivotOnGizmoUi}
    style={`transform: translate(${focusEyeX}px, ${focusEyeY}px) translate(-50%, -50%)`}
    data-testid="gizmo-focus-eye"
    aria-label="Focus camera on gizmo (Ctrl+F)"
    title="Focus camera on gizmo (Ctrl+F)"
    tabindex={focusEyeRevealed ? 0 : -1}
    onpointerenter={() => (focusEyeHoveringIcon = true)}
    onpointerleave={() => (focusEyeHoveringIcon = false)}
    onpointerdown={(event) => event.stopPropagation()}
    onclick={(event) => {
      focusCameraOnGizmo();
      blurAfterMouseActivation(event);
    }}
  >
    <Icon name="eye" size={14} />
  </button>

  {#if viewer.hasAnimation || renderState.hasAudio}
    <div class="timeline-row">
      <div class="timeline-overlay">
        <button
          class="icon-btn"
          style="color: var(--overlay-text)"
          onclick={togglePlay}
          title={viewer.isPlayingAnim ? "Pause" : "Play"}
        >
          <!-- Drawn rather than typed: the ▶/⏸ glyphs differ in both advance
             width and inner weight, so the bar moved and the pause bars
             looked undersized next to the triangle. -->
          {#if viewer.isPlayingAnim}
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <rect x="3" y="2" width="3.5" height="12" fill="currentColor" />
              <rect x="9.5" y="2" width="3.5" height="12" fill="currentColor" />
            </svg>
          {:else}
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <path d="M4 2 L13.5 8 L4 14 Z" fill="currentColor" />
            </svg>
          {/if}
        </button>
        <!-- Keyboard scrubs never set isDraggingAnim, so they refresh per input by design. -->
        <input
          type="range"
          class="timeline-slider slider"
          min="0"
          max={viewer.animationDuration}
          step="0.01"
          value={viewer.frozenProgress ?? viewer.animationProgress}
          oninput={(e) => {
            viewer.animationProgress = parseFloat(e.currentTarget.value);
            void renderState.setStageTime(
              snapToTimeCodes(
                toAbsoluteTime(viewer.animationProgress, startTimeCode()),
                renderState.timeCodes,
              ),
            );
            if (viewer.showBoundingBox && viewer.loadedGroup)
              viewer.sceneBox.setFromObject(viewer.loadedGroup, true);
            viewer.refreshSelectionBox();
          }}
          onmousedown={() => setScrubbing(viewer, true)}
          onmouseup={(e) => {
            setScrubbing(viewer, false);
            blurAfterPointerDrag(e);
          }}
          onchange={() => setScrubbing(viewer, false)}
          onpointercancel={() => setScrubbing(viewer, false)}
          onblur={() => setScrubbing(viewer, false)}
        />
        <span class="timeline-time" title={`${timeCodesPerSecond} fps`}
          >{timelineCurrent} / {timelineEnd}</span
        >
      </div>
      {#if renderState.hasAudio}<AudioVolumeControl />{/if}
    </div>
  {/if}

  {#if !loadOrchestrator.rootFile}
    <div class="empty-state">
      <p>No USD scene loaded.</p>
      <p class="subtitle">Use File > Open USD... or the button to begin.</p>
      {#if recentFiles.entries.length > 0}
        {@const recent = recentFiles.entries[0]}
        <button
          class="primary-btn recent-open"
          title={recent.path}
          onclick={() => void tabsState.openTab(recent.path)}>Open {recent.name}</button
        >
        <p class="subtitle">
          A fuller history is in the <button class="settings-link" onclick={() => onOpenSettings?.()}
            >Settings</button
          > tab.
        </p>
      {/if}
    </div>
  {:else if loadOrchestrator.loadingProgress}
    <div class="loading-overlay">
      <h3>{loadOrchestrator.loadingProgress.stage}...</h3>
    </div>
  {/if}
</section>

<style>
  .viewport {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--bg);
    position: relative;
    overflow: hidden;
  }

  .webgl-canvas {
    position: absolute;
    top: 0;
    left: 0;
    width: 100% !important;
    height: 100% !important;
    display: none;
    z-index: 1;
  }

  .webgl-canvas.visible {
    display: block;
  }

  .gizmo-focus-eye {
    position: absolute;
    top: 0;
    left: 0;
    z-index: 6;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: 50%;
    background: var(--overlay-strong);
    color: var(--overlay-text);
    cursor: pointer;
    opacity: 0;
    pointer-events: none;
    transition: opacity 200ms ease;
  }

  .gizmo-focus-eye.revealed {
    opacity: 1;
    pointer-events: auto;
  }

  /* Hex matches ORBIT_PIVOT_ON_GIZMO_HEX in orbitTarget.ts. */
  .gizmo-focus-eye.pivot-locked {
    border-color: #2dd4bf;
  }

  .timeline-row {
    position: absolute;
    bottom: 20px;
    left: 50%;
    transform: translateX(-50%);
    width: 50%;
    min-width: 300px;
    z-index: 10;
  }

  .timeline-overlay {
    background: var(--overlay-strong);
    padding: 10px 20px;
    border-radius: 8px;
    display: flex;
    align-items: center;
    gap: 12px;
    /* border-box keeps the bar exactly the wrapper's width: content-box
       would add 42px of padding+border past it, which the volume chip
       (anchored at the wrapper's right edge) then overlaps. */
    box-sizing: border-box;
    width: 100%;
    backdrop-filter: blur(4px);
    border: 1px solid var(--border);
  }

  /* ▶ and ⏸ do not share an advance width or an inner weight, so the bar
     resized on play/pause and the pause bars read as too small. The icons are
     now inline SVG; this keeps the button box fixed either way. */
  .timeline-overlay .icon-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 1.5rem;
    height: 1.5rem;
    margin: 0;
    padding: 0;
    flex: none;
  }

  .timeline-slider {
    flex: 1;
  }

  .timeline-time {
    color: var(--overlay-accent);
    font-family: monospace;
    font-size: 12px;
    min-width: 125px;
    text-align: right;
    font-variant-numeric: tabular-nums;
    /* The label is padded with leading spaces to the end label's width;
       default whitespace processing eats them, so the span resizes as the
       digits change. pre keeps the padding literal. */
    white-space: pre;
  }

  .empty-state {
    text-align: center;
    color: var(--text-faint);
    z-index: 2;
  }

  .loading-overlay {
    position: absolute;
    bottom: 20px;
    right: 20px;
    background: var(--overlay-strong);
    padding: 10px 20px;
    border-radius: 6px;
    z-index: 2;
    color: var(--overlay-accent);
  }

  .empty-state p {
    margin: 4px 0;
  }

  .empty-state .subtitle {
    font-size: 13px;
    color: var(--text-muted);
  }

  .recent-open {
    margin: 12px auto 0;
  }

  .settings-link {
    background: none;
    border: none;
    padding: 0;
    font: inherit;
    color: var(--accent);
    cursor: pointer;
    text-decoration: underline;
  }
</style>
