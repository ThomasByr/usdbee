import {
  getMaterialData,
  getPrimDetails,
  getStageTree,
  listVariantSets,
  openUsdPath,
  setAttributeValue as setAttributeValueCommand,
  setAttributeValues as setAttributeValuesCommand,
  setAttributeValuesBatch as setAttributeValuesBatchCommand,
  setPrimMetadata as setPrimMetadataCommand,
  setPrimTexture as setPrimTextureCommand,
  setVariantSelection as setVariantSelectionCommand,
} from "#lib/platform/commands.js";
import type {
  AttributeWritePayload,
  MaterialInfo,
  PrimAttributeWritesPayload,
  PrimDetails,
  PrimNode,
  PrimVariantSets,
  StageInfo,
  ValuePayload,
} from "./types";
import { readStageTime } from "../render/timeReader.js";
import { toggleSelectionPath } from "./selectionModel.js";
import { notificationStore } from "../notifications/notificationStore.svelte";
import { resolveOne } from "../materialx/resolve";
import { mtlxDeps } from "../materialx/deps";

let loadGeneration = 0;
let selectionGeneration = 0;
// The load generation the cached `tree` belongs to (-1 = not fetched yet) and
// the one ensureTree fetch in flight, so concurrent panel mounts share it.
let treeEpoch = -1;
let treeInFlight: { generation: number; promise: Promise<void> } | null = null;
// In-flight guard for refreshSelectedDetails: one details refresh runs
// at a time; triggers landing mid-flight re-run once with the latest
// state instead of piling IPC requests onto the stage actor. The promise
// is kept so overlapping callers await the same completion.
let detailsRefreshInFlight: Promise<void> | null = null;
let detailsRefreshPending = false;
// In-flight stage-wide variant walk: concurrent triggers share it and re-run
// once after it lands when the stage changed meanwhile.
let inventoryInFlight: { generation: number; pending: boolean; promise: Promise<void> } | null = null;

type VariantBaseline = Record<string, Record<string, string | null>>;

function primHasVariantOverrides(entry: PrimVariantSets, baseline: VariantBaseline): boolean {
  const baselineSets = baseline[entry.path];
  if (!baselineSets) return false;
  for (const set of entry.sets ?? []) {
    if (!(set.name in baselineSets)) continue;
    if ((set.authored_selection ?? null) !== baselineSets[set.name]) return true;
  }
  return false;
}

async function resetVariantSets(
  state: {
    activeStageId: number;
    variantBaseline: VariantBaseline;
    setVariantSelectionAt(
      path: string,
      variantSet: string,
      selection: string | null,
      stageId?: number,
    ): Promise<string | null>;
    refreshVariantInventory(): Promise<void>;
  },
  entries: PrimVariantSets[],
): Promise<string | null> {
  const stageId = state.activeStageId;
  let firstError: string | null = null;
  let attempted = false;
  for (const entry of entries) {
    const baselineSets = state.variantBaseline[entry.path];
    if (!baselineSets) continue;
    for (const set of entry.sets ?? []) {
      if (!(set.name in baselineSets)) continue;
      const baseline = baselineSets[set.name];
      if ((set.authored_selection ?? null) === baseline) continue;
      const error = await state.setVariantSelectionAt(entry.path, set.name, baseline, stageId);
      attempted = true;
      if (error !== null && firstError === null) firstError = error;
      if (state.activeStageId !== stageId) return firstError;
    }
  }
  if (attempted && state.activeStageId === stageId) await state.refreshVariantInventory();
  return firstError;
}

export const stageState = $state({
  stageInfo: null as StageInfo | null,
  // The keyed stage map's id of the stage the UI works with (the tab bar
  // switches it); 0 = no stage. Every stage-scoped
  // command invoke carries it.
  activeStageId: 0,
  tree: [] as PrimNode[],
  // A failed get_stage_tree, surfaced by the panel without touching the
  // stage's own status: the viewport does not depend on the tree.
  treeError: null as string | null,
  // Stage-wide variant sets (list_variant_sets) and their open-time
  // selections per path then set, used to mark variant overrides.
  variantInventory: [] as PrimVariantSets[],
  variantBaseline: {} as Record<string, Record<string, string | null>>,
  selectedPath: null as string | null,
  selectedPaths: [] as string[],
  // Bumped whenever the hierarchy tree should scroll to reveal a selection.
  selectionScrollTick: 0,
  selectionScrollPath: null as string | null,
  details: null as PrimDetails | null,
  status: "idle" as "idle" | "loading" | "ready" | "error",
  error: null as string | null,

  async loadStage(path: string): Promise<void> {
    const generation = ++loadGeneration;
    selectionGeneration += 1;
    this.status = "loading";
    this.error = null;
    // The previous stage's notices belong to its scene, not this one.
    notificationStore.clearAll();
    this.selectedPath = null;
    this.selectionScrollPath = null;
    this.selectedPaths = [];
    this.details = null;
    this.tree = [];
    this.treeError = null;
    this.variantInventory = [];
    this.variantBaseline = {};
    try {
      const stageInfo = await openUsdPath(path);
      if (generation !== loadGeneration) return;
      this.activeStageId = stageInfo.stage_id;
      this.stageInfo = stageInfo;
      // The prim tree is lazy (ensureTree): opening must not pay the walk.
      // The variant inventory walks the stage after ready, in the background.
      this.status = "ready";
      void this.refreshVariantInventory();
    } catch (e) {
      if (generation !== loadGeneration) return;
      this.stageInfo = null;
      this.tree = [];
      this.treeError = null;
      this.status = "error";
      this.error = typeof e === "string" ? e : String(e);
    }
  },

  // Reset to the no-stage empty view (closing the last tab).
  // Bumps both generations so in-flight loads/adopts cannot repopulate
  // cleared state.
  clear(): void {
    ++loadGeneration;
    ++selectionGeneration;
    this.activeStageId = 0;
    this.stageInfo = null;
    this.tree = [];
    this.treeError = null;
    this.variantInventory = [];
    this.variantBaseline = {};
    this.selectedPath = null;
    this.selectionScrollPath = null;
    this.selectedPaths = [];
    this.details = null;
    this.status = "idle";
    this.error = null;
    notificationStore.clearAll();
  },

  async adoptOpenedStage(stageInfo: StageInfo): Promise<void> {
    // A bell count never mixes stages: every producer of the adopted stage
    // posts again on its own (the scene build, the stage notice effect).
    notificationStore.clearAll();
    // The epoch bump invalidates the previous stage's lazily-cached tree.
    ++loadGeneration;
    selectionGeneration += 1;
    this.activeStageId = stageInfo.stage_id;
    this.stageInfo = stageInfo;
    this.tree = [];
    this.treeError = null;
    this.variantInventory = [];
    this.variantBaseline = {};
    this.selectedPath = null;
    this.selectionScrollPath = null;
    this.selectedPaths = [];
    this.details = null;
    this.status = "ready";
    this.error = null;
    void this.refreshVariantInventory();
  },

  // Lazy prim tree: the open flow never walks the stage for it. The panel
  // that renders `tree` asks for it here — one fetch per stage epoch, shared
  // by concurrent callers, dropped when the epoch moved on meanwhile.
  async ensureTree(): Promise<void> {
    if (this.status !== "ready") return;
    const generation = loadGeneration;
    if (treeEpoch === generation) return;
    if (treeInFlight?.generation === generation) return treeInFlight.promise;
    const stageId = this.activeStageId;
    const inFlight = { generation, promise: Promise.resolve() };
    treeInFlight = inFlight;
    inFlight.promise = (async () => {
      try {
        const tree = await getStageTree(stageId);
        if (generation !== loadGeneration) return;
        this.tree = tree;
        this.treeError = null;
        treeEpoch = generation;
      } catch (e) {
        if (generation !== loadGeneration) return;
        // Fail-soft: the viewport does not depend on the tree, and the next
        // call retries (treeEpoch stays unset).
        console.warn("usdbee: get_stage_tree failed:", e);
        this.treeError = typeof e === "string" ? e : String(e);
      } finally {
        if (treeInFlight === inFlight) treeInFlight = null;
      }
    })();
    return inFlight.promise;
  },

  // Stage-wide variant inventory (list_variant_sets). Runs detached from the
  // stage open/scene build and is generation-guarded so a stale stage's walk
  // never lands. The baseline snapshots each path/set's selection on its
  // first sighting for the epoch; later sightings of the same entry keep it.
  // Failures are logged and leave the previous inventory (empty after load).
  refreshVariantInventory(): Promise<void> {
    if (this.status !== "ready" || this.activeStageId === 0) return Promise.resolve();
    const generation = loadGeneration;
    if (inventoryInFlight?.generation === generation) {
      inventoryInFlight.pending = true;
      return inventoryInFlight.promise;
    }
    const stageId = this.activeStageId;
    const inFlight = { generation, pending: false, promise: Promise.resolve() };
    inventoryInFlight = inFlight;
    inFlight.promise = (async () => {
      try {
        do {
          inFlight.pending = false;
          const response = await listVariantSets(stageId);
          if (generation !== loadGeneration || this.activeStageId !== stageId) return;
          const inventory = Array.isArray(response) ? response : [];
          this.variantInventory = inventory;
          const baseline = { ...this.variantBaseline };
          for (const entry of inventory) {
            const sets = { ...(baseline[entry.path] ?? {}) };
            for (const set of entry.sets ?? []) {
              if (!(set.name in sets)) sets[set.name] = set.authored_selection ?? null;
            }
            baseline[entry.path] = sets;
          }
          this.variantBaseline = baseline;
        } while (inFlight.pending);
      } catch (e) {
        if (generation === loadGeneration && this.activeStageId === stageId) {
          console.warn("usdbee: list_variant_sets failed:", e);
        }
      } finally {
        if (inventoryInFlight === inFlight) inventoryInFlight = null;
      }
    })();
    return inFlight.promise;
  },

  // True when any inventoried set's current selection differs from its
  // open-time baseline; missing baseline entries and newly appeared sets
  // count as unchanged (a reshaping tree must not light the marker by itself).
  hasVariantOverrides(): boolean {
    for (const entry of this.variantInventory) {
      if (primHasVariantOverrides(entry, this.variantBaseline)) return true;
    }
    return false;
  },

  isVariantPrimOverridden(path: string): boolean {
    const entry = this.variantInventory.find((candidate) => candidate.path === path);
    return entry ? primHasVariantOverrides(entry, this.variantBaseline) : false;
  },

  // Authors every changed set on one prim back to its baseline selection.
  // Missing baseline entries are skipped, and the first backend error is
  // returned after the remaining sets were attempted.
  async resetVariantPrim(path: string): Promise<string | null> {
    const entry = this.variantInventory.find((candidate) => candidate.path === path);
    return entry ? resetVariantSets(this, [entry]) : null;
  },

  async resetAllVariants(): Promise<string | null> {
    return resetVariantSets(this, [...this.variantInventory]);
  },

  // Request a one-off tree scroll to path.
  revealInTree(path: string | null) {
    this.selectionScrollPath = path;
    this.selectionScrollTick += 1;
  },

  // The previous prim's details stay visible (no `details = null`) until the
  // fresh payload lands: nulling them unmounts the inspector body, the panel
  // collapses and the tree's scroll position is lost. Stale details are safe
  // because every consumer keys off `details.path`, and the generation guard
  // below drops out-of-order responses. Resolves true when this call's
  // assignment applied (still the current generation when the payload
  // lands), false when a younger selection superseded it — the awaited
  // refresh paths re-run on false so they never read a stale payload.
  async selectPrim(path: string, preserveSelectionPaths = false): Promise<boolean> {
    const generation = ++selectionGeneration;
    const pathChanged = this.selectedPath !== path;
    this.selectedPath = path;
    if (!preserveSelectionPaths || this.selectedPaths.length === 0) {
      this.selectedPaths = [path];
    }
    if (pathChanged) this.revealInTree(path);
    if (this.status !== "ready") return true;
    try {
      const details = await getPrimDetails(this.activeStageId, path, readStageTime());
      if (generation !== selectionGeneration) return false;
      this.details = details;
      return true;
    } catch (e) {
      if (generation !== selectionGeneration) return false;
      this.details = null;
      this.error = typeof e === "string" ? e : String(e);
      return true;
    }
  },

  // Full deselect (the tree's toggle-off click): the generation bump drops
  // any in-flight details fetch so it cannot repopulate the inspector/gizmo.
  deselectPrim(): void {
    ++selectionGeneration;
    this.selectedPath = null;
    this.selectionScrollPath = null;
    this.selectedPaths = [];
    this.details = null;
  },

  // Select several prims with `primary` as the single current prim; an
  // empty or non-member primary clears the selection.
  async selectMultiplePaths(paths: string[], primary: string | null): Promise<void> {
    const unique = [...new Set(paths)];
    if (!primary || !unique.includes(primary)) {
      this.deselectPrim();
      return;
    }
    const stageId = this.activeStageId;
    this.selectedPaths = unique;
    await this.selectPrim(primary, true);
    if (this.selectedPath === primary && this.activeStageId === stageId) {
      this.selectedPaths = unique;
    }
  },

  // Modifier-click: add a prim to the selection, or remove it with the
  // primary fallback the selection model defines.
  async toggleSelectPrim(path: string): Promise<void> {
    const next = toggleSelectionPath(this.selectedPaths, this.selectedPath, path);
    await this.selectMultiplePaths(next.paths, next.primary);
  },

  // Awaitable: every overlapping caller resolves only once a fetch whose
  // assignment actually applied has landed, so a caller that needs fresh
  // details — the gizmo commit — never reads a stale payload. A fetch
  // superseded by a younger selectPrim (the page's per-event re-select)
  // drops its assignment, so the loop re-issues until one applies.
  refreshSelectedDetails(): Promise<void> {
    if (detailsRefreshInFlight) {
      detailsRefreshPending = true;
      return detailsRefreshInFlight;
    }
    if (!this.selectedPath) return Promise.resolve();
    detailsRefreshInFlight = (async () => {
      try {
        do {
          detailsRefreshPending = false;
          let applied = false;
          while (!applied) {
            const path = this.selectedPath;
            if (!path) return;
            applied = await this.selectPrim(path, true);
          }
        } while (detailsRefreshPending);
      } finally {
        detailsRefreshInFlight = null;
      }
    })();
    return detailsRefreshInFlight;
  },

  // The per-time-step inspector refresh costs
  // ~205 ms of stage work, so while the playhead auto-advances or a timeline
  // drag is in flight it is suppressed — the panel's values go stale by
  // design. The page calls these two hooks from its time-change callback
  // and its pause/drag-end effect.
  detailsSuppressed: false,

  // The page's time-change hook: refresh unless playback is advancing or a
  // timeline drag is in flight (and a stage is loaded).
  onStageTimeChanged(playing: boolean, dragging = false): void {
    this.detailsSuppressed = (playing || dragging) && this.activeStageId !== 0;
    if (!this.detailsSuppressed) void this.refreshSelectedDetails();
  },

  // The page's pause / drag-end hook: exactly one catch-up refresh at the
  // current time. Selection changes bypass this via selectPrim directly.
  onPlaybackPaused(): void {
    if (!this.detailsSuppressed) return;
    this.detailsSuppressed = false;
    void this.refreshSelectedDetails();
  },

  // The usd-stage-changed refresh: an edit can reshape the composed tree
  // (metadata, variants), so a tree the panel already has is refetched and
  // the current prim re-selects for fresh details. A stage whose tree was
  // never opened stays lazy — an edit must not drag it into the prim walk.
  // The viewport manifest rebuild lives in the page (it owns scene
  // integration).
  async refreshAfterEdit(): Promise<void> {
    if (this.status !== "ready") return;
    const generation = loadGeneration;
    const stageId = this.activeStageId;
    const selectedPath = this.selectedPath;
    // A fetch already in flight caches the PRE-edit tree under its epoch,
    // so let it land first, then invalidate that epoch and walk again.
    const inFlight = treeInFlight;
    const fetched = treeEpoch === generation || inFlight?.generation === generation;
    if (inFlight?.generation === generation) await inFlight.promise;
    if (fetched && generation === loadGeneration) {
      treeEpoch = -1;
      await this.ensureTree();
    }
    if (stageId !== this.activeStageId) return;
    if (selectedPath && this.selectedPath === selectedPath) {
      await this.selectPrim(selectedPath, true);
    }
    if (generation !== loadGeneration || stageId !== this.activeStageId) return;
    void this.refreshVariantInventory();
  },

  // Composed details for an arbitrary prim, without moving the selection —
  // the appearance popover reads non-selected rows through this.
  async fetchPrimDetails(path: string): Promise<PrimDetails | null> {
    try {
      return await getPrimDetails(this.activeStageId, path, readStageTime());
    } catch {
      return null;
    }
  },

  // The prim's bound-material report (get_material_data); null when the
  // command fails. Unbound answers the prim's own name with a null surface; a
  // binding into a MaterialX document or an embedded MaterialX graph is
  // resolved here, through the same cache as the load, so the caller sees what
  // the viewport draws.
  async getMaterialInfo(path: string): Promise<MaterialInfo | null> {
    try {
      const info = await getMaterialData(this.activeStageId, path);
      if (!info.mtlx_source && !info.embedded_mtlx) return info;
      return await resolveOne(info, mtlxDeps(this.activeStageId)).catch(() => info);
    } catch {
      return null;
    }
  },

  // Author an attribute value on the selected prim (session layer); returns
  // the backend error string, or null on success. Time is the viewer's
  // current USD time code so sampled edits land where the user is looking;
  // uniform attributes (xformOpOrder) pass null to author the default.
  // An explicit `path` (appearance popover, branch application) authors
  // that prim instead, without moving the selection.
  async setAttributeValue(
    name: string,
    value: ValuePayload,
    time: number | null = readStageTime(),
    path: string | null = null,
    stageId: number | null = null,
  ): Promise<string | null> {
    const target = path ?? this.selectedPath;
    if (!target) return "no prim selected";
    try {
      await setAttributeValueCommand(stageId ?? this.activeStageId, target, name, value, time);
      return null;
    } catch (e) {
      return typeof e === "string" ? e : String(e);
    }
  },

  // Author several attribute values on one prim in ONE layer transaction
  // (one undo entry; all-or-nothing). The gizmo commit needs this: its op
  // value, pivot residual and xformOpOrder author together.
  async setAttributeValues(
    writes: AttributeWritePayload[],
    path: string | null = null,
    stageId: number | null = null,
    clearNames: string[] = [],
  ): Promise<string | null> {
    const target = path ?? this.selectedPath;
    if (!target) return "no prim selected";
    try {
      await setAttributeValuesCommand(stageId ?? this.activeStageId, target, writes, clearNames);
      return null;
    } catch (e) {
      return typeof e === "string" ? e : String(e);
    }
  },

  // Author several prims' batches in ONE layer transaction (one undo entry;
  // all-or-nothing). Returns the backend error, or null on success.
  async setAttributeValuesBatch(
    writesBatch: PrimAttributeWritesPayload[],
    stageId: number | null = null,
  ): Promise<string | null> {
    try {
      await setAttributeValuesBatchCommand(stageId ?? this.activeStageId, writesBatch);
      return null;
    } catch (e) {
      return typeof e === "string" ? e : String(e);
    }
  },

  // Author a metadata field on the selected prim; an explicit `path`
  // (appearance popover, branch application) authors that prim instead.
  // The usd-stage-changed event drives the tree/details/manifest refresh.
  async setPrimMetadata(
    key: string,
    value: ValuePayload,
    path: string | null = null,
    stageId: number | null = null,
  ): Promise<string | null> {
    const target = path ?? this.selectedPath;
    if (!target) return "no prim selected";
    try {
      await setPrimMetadataCommand(stageId ?? this.activeStageId, target, key, value);
      return null;
    } catch (e) {
      return typeof e === "string" ? e : String(e);
    }
  },

  // Author (or clear, with null) one variant-set selection on an explicit
  // prim path; a switch reshapes the composed tree, so the usd-stage-changed
  // event drives the refresh.
  async setVariantSelectionAt(
    path: string,
    variantSet: string,
    selection: string | null,
    stageId?: number,
  ): Promise<string | null> {
    try {
      await setVariantSelectionCommand(stageId ?? this.activeStageId, path, variantSet, selection);
      return null;
    } catch (e) {
      return typeof e === "string" ? e : String(e);
    }
  },

  // Author (or clear, with null) one variant-set selection on the selected
  // prim; a switch reshapes the composed tree, so the usd-stage-changed
  // event drives the refresh.
  async setVariantSelection(variantSet: string, selection: string | null): Promise<string | null> {
    if (!this.selectedPath) return "no prim selected";
    return this.setVariantSelectionAt(this.selectedPath, variantSet, selection);
  },

  // Author (or clear, with null) a texture material for `path`: the backend
  // builds a full-prim-path-derived PreviewSurface network under /Looks
  // and binds it to the prim. The explicit path (not the selection) serves
  // branch application, which loops over many gprims.
  async setPrimTexture(
    path: string,
    texture: string | null,
    stageId: number | null = null,
  ): Promise<string | null> {
    try {
      await setPrimTextureCommand(stageId ?? this.activeStageId, path, texture);
      return null;
    } catch (e) {
      return typeof e === "string" ? e : String(e);
    }
  },
});
