<script lang="ts">
  import "./lib/styles/tokens.css";
  import "./app.css";
  import {
    frontendReady,
    getOmniverseUrl,
    listStages,
    saveWindowState,
    setOmniverseUrl,
  } from "#lib/platform/commands.js";
  import { getCurrentWindow } from "#lib/platform/desktop.js";
  import {
    onOpenAbout,
    onOpenExportModal,
    onOpenSaveDialog,
    onUsdStageChanged,
  } from "#lib/platform/events.js";
  import { onMount, tick, untrack } from "svelte";
  import ErrorModal from "#lib/components/ErrorModal.svelte";
  import TabBar from "#lib/components/TabBar.svelte";
  import FilesTab from "#lib/components/tabs/FilesTab.svelte";
  import HierarchyTab from "#lib/components/tabs/HierarchyTab.svelte";
  import RenderingTab from "#lib/components/tabs/RenderingTab.svelte";
  import LayerTextTab from "#lib/components/tabs/LayerTextTab.svelte";
  import SettingsTab from "#lib/components/tabs/SettingsTab.svelte";
  import ExportModal from "#lib/components/ExportModal.svelte";
  import ConfirmModal from "#lib/components/ConfirmModal.svelte";
  import SaveDialog from "#lib/components/SaveDialog.svelte";
  import { runExport } from "#lib/three/VideoExporter.js";
  import {
    viewerSettings,
    loadGraphicsPreferences,
    saveGraphicsPreferences,
  } from "#lib/state/viewerSettings.svelte.js";
  import {
    controlsState,
    loadControlPreferences,
    saveControlPreferences,
  } from "#lib/state/controlsState.svelte.js";
  import { stageState } from "#lib/stage/stageState.svelte.js";
  import { tabsState } from "#lib/state/tabsState.svelte.js";
  import { initDragDrop } from "#lib/dnd/dragDrop.js";
  import { editState } from "#lib/state/editState.svelte.js";
  import { loadOrchestrator } from "#lib/state/loadOrchestrator.svelte.js";
  import { initTheme } from "#lib/state/themeState.svelte.js";
  import { loadPlaybackState } from "#lib/state/playbackState.svelte.js";
  import { loadCompatReport } from "#lib/state/compatState.svelte.js";
  import { loadGpuStatus } from "#lib/state/gpuState.svelte.js";
  import { windowCloseConfirmNeeded } from "#lib/state/closeGuard.js";
  import { layerTextState } from "#lib/state/layerTextState.svelte.js";
  import { renderState, toAbsoluteTime } from "#lib/render/renderState.svelte.js";
  import type { GizmoMode } from "#lib/render/xformOps.js";
  import {
    focusCameraOnGizmo,
    getGizmoGate,
    isGizmoDragging,
    toggleGizmoSpace,
  } from "#lib/render/gizmoCommit.svelte.js";
  import { shouldApplyGizmoModeShortcut } from "#lib/render/gizmoControlsModel.js";
  import { watchStageNotices } from "#lib/stage/stageNoticeEffect.svelte.js";
  import { notificationStore } from "#lib/notifications/notificationStore.svelte.js";
  import NotificationToast from "#lib/components/NotificationToast.svelte";
  import Viewport from "#lib/components/Viewport.svelte";
  import { clearCameraNotice } from "#lib/state/cameraNotice.svelte.js";
  import CommandPalette from "#lib/components/CommandPalette.svelte";
  import AboutModal from "#lib/components/AboutModal.svelte";
  import { updateState, checkForUpdates, startupAutoCheck } from "#lib/state/updateState.svelte.js";
  import { paletteState } from "#lib/state/commandPaletteState.svelte.js";
  import { dispatchCommand } from "#lib/commands/dispatch.js";
  import { matchesBinding, shouldHandleGlobalKeydown } from "#lib/utils/keys.js";
  import { hasOpenModal } from "#lib/components/Modal.svelte";
  import { RendererKit } from "#lib/three/RendererKit.svelte.js";

  // State
  let viewer = new RendererKit();
  let activeTab = $state<"files" | "scene" | "rendering" | "settings" | "layers">("files");

  // Rendering Controls
  let hasShownWindow = false;

  // Light Positioning State (bound into RenderingTab, fed to the Viewport)
  let lightAzimuth = $state<number>(45); // Degrees (-180 to 180)
  let lightElevation = $state<number>(45); // Degrees (0 to 90)

  // The viewport's empty state links here: switching tabs only mounts the
  // panel, so the scroll waits for the DOM update.
  async function openSettingsAtRecent(): Promise<void> {
    activeTab = "settings";
    await tick();
    document.getElementById("recent-files")?.scrollIntoView({ block: "start" });
  }

  // The compat notice warns about the Rendering tab's Compatibility group,
  // so it opens there instead of Settings.
  async function openRenderingCompatSettings(): Promise<void> {
    activeTab = "rendering";
    await tick();
    document.getElementById("compat-group")?.scrollIntoView({ block: "nearest" });
  }

  // The rendering tab's camera picker runs the palette's own two commands.
  function pickRenderingCamera(path: string | null) {
    return dispatchCommand(
      viewer,
      path === null ? "release_camera" : "look_through_camera",
      path === null ? {} : { path },
      { guarded: true },
    );
  }

  // The active gizmo mode: the Viewport/Toolbar toggle it, the keyboard
  // shortcuts below write it. Owned here so the shortcuts stay page glue.
  let gizmoMode = $state<GizmoMode>("translate");

  // Sidebar resize state
  let sidebarWidth = $state<number>(320);
  let isResizing = $state<boolean>(false);
  let showExportModal = $state<boolean>(false);
  let showAboutModal = $state<boolean>(false);
  // Which size the About dialog opens at: the compact one carries the version
  // and the update section only.
  let aboutFull = $state<boolean>(false);
  // The export modal previews frames by stepping the stage time, so the
  // playhead moves as soon as it opens. Snapshot on open, restore on close.
  let exportView = $state<{ progress: number; playing: boolean } | null>(null);
  let showSaveModal = $state<boolean>(false);
  // The OS close request is intercepted while any layer carries
  // unsaved edits; the modal's confirm is the only path that destroys the
  // window.
  let showCloseConfirm = $state<boolean>(false);
  // The guard aggregates every open stage; these hold the totals
  // the confirm modal shows.
  let closeConfirmDirty = $state<number>(0);
  let closeConfirmDraft = $state<boolean>(false);
  let isExporting = $state<boolean>(false);
  let exportProgress = $state<number>(0);
  let exportStage = $state<string>("Exporting...");
  let exportRenderProgress = $state<number>(0);
  let exportRenderStage = $state<string>("Rendering Frames...");
  let exportAbort: AbortController | null = null;

  // Keybindings State

  let omniverseUrl = $state<string>("http://localhost:34080");

  async function updateOmniverseUrl() {
    try {
      await setOmniverseUrl(omniverseUrl);
    } catch (e) {
      console.error("Failed to save Omniverse URL:", e);
      notificationStore.push({
        id: "omniverse:save-error",
        kind: "error",
        text: `Omniverse URL save failed: ${e instanceof Error ? e.message : String(e)}`,
      });
      try {
        omniverseUrl = await getOmniverseUrl();
      } catch {}
    }
  }

  // Playhead units: the UI layer — timeline slider, progress
  // display, ExportModal range inputs — works in 0..(end-start) offsets.
  // These two helpers are the ONLY boundary back to the absolute USD time
  // codes that setStageTime speaks, applied wherever the UI steps the
  // stage (slider, playback, preview, export frames).
  function startTimeCode(): number {
    return stageState.stageInfo?.start_time_code ?? 0;
  }

  // The open snapshot survives the modal's own preview steps: the close
  // handler is the only place that puts the playhead and the freeze back.
  function openExport() {
    if (showExportModal) return;
    exportView = { progress: viewer.animationProgress, playing: viewer.isPlayingAnim };
    viewer.frozenProgress = exportView.progress;
    showExportModal = true;
  }

  async function closeExport() {
    exportAbort?.abort();
    const view = exportView;
    // Clearing first makes a second call (export complete, then the modal's
    // own close) a no-op instead of a restore of a stale playhead.
    exportView = null;
    showExportModal = false;
    viewer.frozenProgress = null;
    if (!view) return;
    viewer.animationProgress = view.progress;
    viewer.isPlayingAnim = view.playing;
    // Same absolute-time step the modal's preview and the exporter use.
    await renderState.setStageTime(toAbsoluteTime(view.progress, startTimeCode()));
  }

  async function handleExport(detail: any) {
    console.log("handleExport called with", detail);

    isExporting = true;
    exportProgress = 0;
    exportStage = "Exporting...";
    exportRenderProgress = 0;
    exportRenderStage = "Rendering Frames...";
    const abort = new AbortController();
    exportAbort = abort;

    try {
      await runExport(
        {
          renderer: viewer.renderer,
          scene: viewer.scene!,
          camera: viewer.camera,
          animationDuration: viewer.animationDuration,
          animationProgress: viewer.animationProgress,
          // The exporter steps USD time codes — the rate is
          // time_codes_per_second and each frame re-fetches animated geometry
          // through setStageTime.
          playbackRate: stageState.stageInfo?.time_codes_per_second ?? 24,
          onBeforeFrame: (t: number) => renderState.setStageTime(toAbsoluteTime(t, startTimeCode())),
          signal: abort.signal,
        },
        detail,
        {
          onProgress: (stage, percent, phase) => {
            if (phase === "render") {
              exportRenderStage = stage;
              exportRenderProgress = percent;
            } else {
              exportStage = stage;
              exportProgress = percent;
            }
            if (
              stage.includes("Video") ||
              stage.includes("Frames") ||
              stage.includes("Encoding") ||
              stage.includes("Saving")
            ) {
              loadOrchestrator.loadingProgress = { stage, percent };
            }
          },
          onComplete: () => {
            isExporting = false;
            loadOrchestrator.loadingProgress = null;
          },
          onError: (msg) => {
            loadOrchestrator.openErrorModal(msg);
            isExporting = false;
            loadOrchestrator.loadingProgress = null;
          },
        },
      );
    } finally {
      // Success, error, cancel and throw all leave through the same restore,
      // so the export button and progress bar never stick.
      if (exportAbort === abort) exportAbort = null;
      isExporting = false;
      loadOrchestrator.loadingProgress = null;
      void closeExport();
    }
  }

  // The stage's composition messages and notices go to the app's notice
  // channel (corner toasts + bell). A failed open keeps the blocking modal:
  // that is the failure of the action the user just took, and the tree only
  // carries the generic text.
  watchStageNotices(
    () => ({
      status: stageState.status,
      error: stageState.error,
      compositionErrors: stageState.stageInfo?.composition_errors ?? [],
      compositionNotices: stageState.stageInfo?.composition_notices ?? [],
    }),
    (notice) => notificationStore.push(notice),
    (text) => loadOrchestrator.openErrorModal(text),
  );

  $effect(() => {
    viewer.showExportModal = showExportModal;
  });

  // Pause/scrub-end catch-up for the suppressed per-step inspector refresh
  // (see onStageTimeChanged): one refresh when playback stops and any drag
  // has ended. untrack keeps the effect keyed to the play/drag flags alone.
  $effect(() => {
    if (viewer.isPlayingAnim || viewer.isDraggingAnim) return;
    untrack(() => stageState.onPlaybackPaused());
  });

  // The startup auto-check is silent and no dialog is open when it runs, so a
  // hit would otherwise stay invisible. Opening About is its only notice; a
  // silent failure leaves the status at "idle" and opens nothing.
  $effect(() => {
    if (updateState.status === "available") {
      aboutFull = false;
      showAboutModal = true;
    }
  });

  // A stage switch replaces the cameras, so a card naming the old one would
  // outlive its stage for the rest of the fade.
  $effect(() => {
    void stageState.activeStageId;
    clearCameraNotice();
  });

  onMount(() => {
    // Open the confirm-per-save dialog: only its confirm button ever writes
    // USD content to disk. The dialog refreshes the dirty-layer list on open.
    async function openSaveDialog() {
      if (!stageState.stageInfo) return;
      showSaveModal = true;
      await editState.refresh();
    }

    // Global keyboard shortcuts
    const handleGlobalKeydown = (e: KeyboardEvent) => {
      // The palette owns the keyboard while it is open, open modals take every
      // shortcut, and bare keys must not fire while a text field has focus
      // (Ctrl/Cmd combos stay live so mod+p opens the palette mid-typing).
      if (
        !shouldHandleGlobalKeydown({
          modalOpen: hasOpenModal(),
          paletteOpen: paletteState.open,
          tagName: document.activeElement?.tagName,
          hasModifier: e.ctrlKey || e.metaKey,
        })
      )
        return;
      if (matchesBinding(e, controlsState.keybindings.commandPalette)) {
        e.preventDefault();
        paletteState.openPalette();
        return;
      }
      if (document.activeElement?.tagName === "INPUT" || document.activeElement?.tagName === "TEXTAREA")
        return;
      // Tab shortcuts come before the plain-key map: Tab would move focus and
      // Ctrl+W would otherwise reach the webview. They also drop keys held from
      // before the chord, so a held Shift cannot keep descending mid-switch.
      const kb = controlsState.keybindings;
      if (matchesBinding(e, kb.nextTab)) {
        e.preventDefault();
        viewer.keysPressed.clear();
        void tabsState.cycleTab(1);
        return;
      }
      if (matchesBinding(e, kb.previousTab)) {
        e.preventDefault();
        viewer.keysPressed.clear();
        void tabsState.cycleTab(-1);
        return;
      }
      // Page keys reorder the active tab instead of switching to a neighbour.
      if (matchesBinding(e, kb.swapTabNext)) {
        e.preventDefault();
        viewer.keysPressed.clear();
        tabsState.swapTab(1);
        return;
      }
      if (matchesBinding(e, kb.swapTabPrevious)) {
        e.preventDefault();
        viewer.keysPressed.clear();
        tabsState.swapTab(-1);
        return;
      }
      if (matchesBinding(e, kb.closeTab)) {
        e.preventDefault();
        viewer.keysPressed.clear();
        void tabsState.closeTab(tabsState.activeId);
        return;
      }
      if (matchesBinding(e, kb.focusGizmo)) {
        e.preventDefault();
        focusCameraOnGizmo();
        return;
      }
      if (matchesBinding(e, kb.selectStage)) {
        e.preventDefault();
        const stageIdBefore = stageState.activeStageId;
        const selectedBefore = stageState.selectedPath;
        void (async () => {
          await stageState.ensureTree();
          if (stageState.activeStageId !== stageIdBefore || stageState.selectedPath !== selectedBefore)
            return;
          const root = stageState.tree[0];
          if (root) {
            await stageState.selectPrim(root.path);
            stageState.revealInTree(root.path);
          }
        })();
        return;
      }
      // The mod file and undo chords: the only mod actions past the tab block.
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "o") {
        e.preventDefault();
        void loadOrchestrator.openUsdFile();
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void openSaveDialog();
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "e") {
        e.preventDefault();
        openExport();
      }
      // Undo/redo. Ctrl+Z undoes; Ctrl+Shift+Z / Ctrl+Y redoes.
      // The INPUT/TEXTAREA guard above keeps text-field edits intact.
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "z") {
        e.preventDefault();
        void editState.undo();
      }
      if (
        ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "z") ||
        ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y")
      ) {
        e.preventDefault();
        void editState.redo();
      }
      // The chords above are the only mod actions: no bare key below may see a
      // held modifier, or Ctrl+Shift+Tab would also descend.
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      viewer.keysPressed.add(e.key.toLowerCase());
      // Configurable gizmo mode shortcuts (Settings > Keyboard; defaults 1/2/3).
      const key = e.key.toLowerCase();
      if (key === kb.nextFrame || key === kb.previousFrame) {
        // Arrows would scroll the page; the dispatcher owns pause and clamping.
        e.preventDefault();
        void dispatchCommand(viewer, key === kb.nextFrame ? "next_frame" : "previous_frame", {}).catch(
          () => {},
        );
        return;
      }
      if (key === kb.playPause) viewer.isPlayingAnim = !viewer.isPlayingAnim;
      else if (key === kb.gizmoTranslate) {
        if (
          shouldApplyGizmoModeShortcut(
            Boolean(stageState.selectedPath),
            getGizmoGate().attachable,
            isGizmoDragging(),
          )
        )
          gizmoMode = "translate";
      } else if (key === kb.gizmoRotate) {
        if (
          shouldApplyGizmoModeShortcut(
            Boolean(stageState.selectedPath),
            getGizmoGate().attachable,
            isGizmoDragging(),
          )
        )
          gizmoMode = "rotate";
      } else if (key === kb.gizmoScale) {
        if (
          shouldApplyGizmoModeShortcut(
            Boolean(stageState.selectedPath),
            getGizmoGate().attachable,
            isGizmoDragging(),
          )
        )
          gizmoMode = "scale";
      } else if (key === kb.gizmoToggleSpace) toggleGizmoSpace();
      // The dispatcher raises the notice; a second call here would show it twice.
      else if (key === kb.cycleCamera) void dispatchCommand(viewer, "cycle_camera", {}).catch(() => {});
    };
    const handleGlobalKeyup = (e: KeyboardEvent) => {
      viewer.keysPressed.delete(e.key.toLowerCase());
    };
    window.addEventListener("keydown", handleGlobalKeydown);
    window.addEventListener("keyup", handleGlobalKeyup);

    // Initialize backend config
    getOmniverseUrl()
      .then((url) => {
        if (url) omniverseUrl = url;
      })
      .catch(console.warn);

    loadControlPreferences();
    loadGraphicsPreferences();
    loadPlaybackState();
    // The startup compat decision drives the banner, so it cannot wait for the
    // Settings tab to be opened.
    void loadCompatReport();
    // Status read on startup so the Settings tab is ready.
    void loadGpuStatus();
    const stopThemeListener = initTheme();
    let savedWidth: string | null = null;
    try {
      savedWidth = localStorage.getItem("sidebarWidth");
    } catch {
      savedWidth = null;
    }
    if (savedWidth) {
      let parsed = parseInt(savedWidth);
      if (!isNaN(parsed) && parsed >= 150) {
        sidebarWidth = parsed;
      }
    }

    renderState.onTimeChange = () => {
      // Suppress the ~205 ms inspector refresh while the
      // playhead auto-advances or the timeline slider is dragged; the effect
      // above catches up once when both are done.
      stageState.onStageTimeChanged(viewer.isPlayingAnim, viewer.isDraggingAnim);
    };

    // Listeners for Rust events
    const unlisteners = [
      onOpenAbout<{ check: boolean; full: boolean }>((event) => {
        aboutFull = event.payload?.full === true;
        showAboutModal = true;
        if (event.payload?.check) void checkForUpdates();
      }),
      onOpenExportModal(() => {
        console.log("RECEIVED open-export-modal from Rust!");
        openExport();
      }),
      onOpenSaveDialog(() => {
        void openSaveDialog();
      }),
      // The scene-side of usd-stage-changed moves with the Viewport; the
      // page keeps the selected-prim details refresh for the inspector.
      onUsdStageChanged((event) => {
        const payload = event.payload as { stage_id?: number } | null;
        if (payload?.stage_id !== stageState.activeStageId) return;
        void stageState.refreshAfterEdit();
      }),
    ];

    // Editing state: subscribes to usd-stage-changed (dirty-layer and
    // undo-state refresh) and primes the edit-target/dirty-layer snapshot.
    unlisteners.push(editState.init());

    // Dropped USD files open as stages (mixed or non-USD drops
    // surface the shared error modal and open nothing).
    unlisteners.push(
      initDragDrop(
        (path) => tabsState.openTab(path),
        (msg) => loadOrchestrator.openErrorModal(msg),
      ),
    );

    // The guard aggregates dirt across ALL open stages
    // (list_stages dirty counts) plus the active stage's unapplied text
    // draft — not just the active tab. preventDefault must run
    // synchronously, so the clean path destroys the window explicitly
    // once the check resolves; the decision logic is pure code in
    // closeGuard.ts (Vitest-pinned).
    unlisteners.push(
      getCurrentWindow().onCloseRequested((event) => {
        event.preventDefault();
        void (async () => {
          const summaries = (await listStages().catch(() => null)) ?? [
            {
              stage_id: stageState.activeStageId,
              root_identifier: "",
              dirty_count: editState.dirtyLayers.length,
            },
          ];
          if (windowCloseConfirmNeeded(summaries, layerTextState.draftDirty)) {
            closeConfirmDirty = summaries.reduce((total, s) => total + s.dirty_count, 0);
            closeConfirmDraft = layerTextState.draftDirty;
            showCloseConfirm = true;
          } else {
            // destroy() bypasses the CloseRequested hook, so save here first.
            await saveWindowState().catch(console.warn);
            getCurrentWindow().destroy().catch(console.warn);
          }
        })();
      }),
    );

    // Register first, then tell Rust the page is ready: a menu click that lands
    // in between is held in Rust and flushed by this call.
    void Promise.allSettled(unlisteners)
      .then(() => frontendReady())
      .catch(console.warn);

    // Silent startup check, gated on the persisted preference and delayed past
    // the first stage load.
    void startupAutoCheck();

    // Cleanup listeners
    return () => {
      stopThemeListener();
      window.removeEventListener("keydown", handleGlobalKeydown);
      window.removeEventListener("keyup", handleGlobalKeyup);
      unlisteners.forEach((u) => u.then((f) => f()));
      renderState.onTimeChange = null;
    };
  });

  // Storage can be unavailable or full; width state already updated.
  function persistSidebarWidth(width: number) {
    try {
      localStorage.setItem("sidebarWidth", width.toString());
    } catch {}
  }

  // Sidebar drag logic
  function startResize(e: MouseEvent) {
    isResizing = true;
    document.body.style.cursor = "col-resize";

    const onMouseMove = (moveEvent: MouseEvent) => {
      if (!isResizing) return;
      sidebarWidth = clampSidebarWidth(moveEvent.clientX);
    };

    const onMouseUp = () => {
      isResizing = false;
      document.body.style.cursor = "";
      persistSidebarWidth(sidebarWidth);
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
      // Trigger resize for Three.js
      window.dispatchEvent(new Event("resize"));
    };

    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
  }

  // Keyboard equivalent of the drag: the separator is
  // focusable, arrow keys nudge the width and persist like a drag release.
  const SIDEBAR_STEP = 16;

  function clampSidebarWidth(width: number): number {
    const maxAllowed = window.innerWidth > 0 ? window.innerWidth - 100 : 3000;
    return Math.min(Math.max(width, 150), maxAllowed);
  }

  function resizeByKey(e: KeyboardEvent) {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    sidebarWidth = clampSidebarWidth(sidebarWidth + (e.key === "ArrowLeft" ? -SIDEBAR_STEP : SIDEBAR_STEP));
    persistSidebarWidth(sidebarWidth);
    window.dispatchEvent(new Event("resize"));
  }
</script>

<div class="app-shell">
  <TabBar />
  <main class="app-layout" class:resizing={isResizing}>
    <!-- Sidebar for Dependency Tree -->
    <aside class="sidebar" style="width: {sidebarWidth}px;">
      <div class="sidebar-header">
        <h2>
          USDA / Asset Graph
          {#if editState.dirtyLayers.length > 0}
            <span
              class="dirty-dot"
              title="{editState.dirtyLayers.length} layer(s) with unsaved changes — Ctrl+S to save"
            ></span>
          {/if}
        </h2>
        <div class="header-actions">
          <button
            class="primary-btn"
            onclick={() => void loadOrchestrator.openUsdFile()}
            title="Open USD File"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
            </svg>
            Open
          </button>
          <button
            class="primary-btn"
            onclick={openExport}
            disabled={loadOrchestrator.loadingProgress !== null || loadOrchestrator.rootFile === null}
            title="Export Scene"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
              <polyline points="7 10 12 15 17 10"></polyline>
              <line x1="12" y1="15" x2="12" y2="3"></line>
            </svg>
            Export
          </button>
        </div>
      </div>

      <div class="tab-bar">
        <button class="tab-btn" class:active={activeTab === "files"} onclick={() => (activeTab = "files")}
          >Files</button
        >
        <button class="tab-btn" class:active={activeTab === "scene"} onclick={() => (activeTab = "scene")}
          >Hierarchy</button
        >
        <button
          class="tab-btn"
          class:active={activeTab === "rendering"}
          onclick={() => (activeTab = "rendering")}>Rendering</button
        >
        <button class="tab-btn" class:active={activeTab === "layers"} onclick={() => (activeTab = "layers")}
          >Layer Text</button
        >
        <button
          class="tab-btn"
          class:active={activeTab === "settings"}
          onclick={() => (activeTab = "settings")}>Settings</button
        >
      </div>

      {#if loadOrchestrator.loadingProgress}
        <div class="progress-box">
          <p>{loadOrchestrator.loadingProgress.stage}</p>
          <div class="progress-bar">
            <div class="progress-fill" style="width: {loadOrchestrator.loadingProgress.percent}%"></div>
          </div>
        </div>
      {/if}

      <div class="dependency-tree">
        {#if activeTab === "files"}
          <FilesTab {viewer} />
        {/if}
        {#if activeTab === "scene"}
          <HierarchyTab {viewer} />
        {/if}

        {#if activeTab === "rendering"}
          <RenderingTab
            bind:maxFps={viewerSettings.maxFps}
            bind:renderScale={viewerSettings.renderScale}
            {saveGraphicsPreferences}
            bind:toneMapping={viewerSettings.toneMapping}
            bind:toneExposure={viewerSettings.toneExposure}
            bind:ambientIntensity={viewerSettings.ambientIntensity}
            bind:dirIntensity={viewerSettings.dirIntensity}
            bind:shadowsEnabled={viewerSettings.shadowsEnabled}
            bind:shadowMapSize={viewerSettings.shadowMapSize}
            bind:shadowMapType={viewerSettings.shadowMapType}
            bind:anisotropy={viewerSettings.anisotropy}
            bind:envMapIntensity={viewerSettings.envMapIntensity}
            bind:backgroundColor={viewer.backgroundColor}
            bind:lightAzimuth
            bind:lightElevation
            bind:lightingSource={viewerSettings.lightingSource}
            bind:sceneLightScale={viewerSettings.sceneLightScale}
            bind:lightUnits={viewerSettings.lightUnits}
            bind:transmissionMode={viewerSettings.transmissionMode}
            bind:transmissionQuality={viewerSettings.transmissionQuality}
            bind:transmissionThickness={viewerSettings.transmissionThickness}
            bind:normalMapStrength={viewerSettings.normalMapStrength}
            bind:normalMapFlipGreen={viewerSettings.normalMapFlipGreen}
            bind:clearcoatScale={viewerSettings.clearcoatScale}
            bind:clearcoatRoughnessScale={viewerSettings.clearcoatRoughnessScale}
            bind:roughnessScale={viewerSettings.roughnessScale}
            bind:metalnessScale={viewerSettings.metalnessScale}
            bind:udimMipmaps={viewerSettings.udimMipmaps}
            bind:shadowBiasScale={viewerSettings.shadowBiasScale}
            bind:maxExrSize={viewerSettings.maxExrSize}
            cameras={viewer.stageCameras}
            activeCameraPath={viewer.pinnedCamera ? viewer.pinnedCameraPath : null}
            pickCamera={pickRenderingCamera}
          />
        {/if}
        {#if activeTab === "layers"}
          <LayerTextTab />
        {/if}
        {#if activeTab === "settings"}
          <SettingsTab
            bind:showWireframe={viewer.showWireframe}
            bind:showGrid={viewer.showGrid}
            bind:showBoundingBox={viewer.showBoundingBox}
            bind:moveSpeedFactor={controlsState.moveSpeedFactor}
            bind:rotSpeedFactor={controlsState.rotSpeedFactor}
            bind:invertMouseX={controlsState.invertMouseX}
            bind:invertMouseY={controlsState.invertMouseY}
            bind:mouseButtonLeft={controlsState.mouseButtonLeft}
            bind:mouseButtonMiddle={controlsState.mouseButtonMiddle}
            bind:mouseButtonRight={controlsState.mouseButtonRight}
            bind:keybindings={controlsState.keybindings}
            bind:activeCameraIndex={viewer.activeCameraIndex}
            bind:omniverseUrl
            usdCameras={viewer.usdCameras}
            hasAnimation={viewer.hasAnimation}
            triangleCount={viewer.triangleCount}
            {saveControlPreferences}
            keysPressed={viewer.keysPressed}
            {updateOmniverseUrl}
            usingGpu={viewer.activeGpuName()}
          />
        {/if}
      </div>
    </aside>

    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      class="resize-handle"
      onmousedown={startResize}
      onkeydown={resizeByKey}
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize sidebar"
      tabindex="0"
    ></div>

    <!-- Main View for 3D Render Surface -->
    <Viewport
      {viewer}
      bind:gizmoMode
      {lightAzimuth}
      {lightElevation}
      onOpenSettings={() => void openSettingsAtRecent()}
      onOpenRenderingSettings={() => void openRenderingCompatSettings()}
    />
  </main>
</div>

{#if loadOrchestrator.modalError}
  <ErrorModal error={loadOrchestrator.modalError} onClose={loadOrchestrator.closeErrorModal} />
{/if}

<NotificationToast />

{#if showSaveModal}
  <SaveDialog onClose={() => (showSaveModal = false)} />
{/if}

{#if showExportModal}
  <ExportModal
    onClose={() => void closeExport()}
    renderer={viewer.renderer}
    scene={viewer.scene}
    camera={viewer.camera}
    hasAnimation={viewer.hasAnimation}
    animationDuration={viewer.animationDuration}
    animationProgress={viewer.animationProgress}
    previewAt={(t: number) => renderState.setStageTime(toAbsoluteTime(t, startTimeCode()))}
    {isExporting}
    {exportProgress}
    {exportStage}
    renderProgress={exportRenderProgress}
    renderStage={exportRenderStage}
    onExport={handleExport}
  />
{/if}

{#if showAboutModal}
  <AboutModal full={aboutFull} onClose={() => (showAboutModal = false)} />
{/if}

{#if showCloseConfirm}
  <ConfirmModal
    title="Unsaved changes"
    cancelLabel="Cancel"
    confirmLabel="Close anyway"
    danger
    onCancel={() => (showCloseConfirm = false)}
    onConfirm={() => {
      showCloseConfirm = false;
      void saveWindowState()
        .catch(console.warn)
        .finally(() => getCurrentWindow().destroy().catch(console.warn));
    }}
  >
    <p>
      {closeConfirmDirty} layer(s) with unsaved edits across open stages{closeConfirmDraft
        ? " and an unapplied text draft"
        : ""}. Quit anyway and lose them?
    </p>
  </ConfirmModal>
{/if}

<CommandPalette />
