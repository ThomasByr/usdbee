import type { TransformWriteTiming } from "./xformOps.js";

export type GizmoSpace = "world" | "local";
export type PivotMode = "bboxCenter" | "primOrigin" | "custom";

export interface GizmoSettings {
  space: GizmoSpace;
  snapEnabled: boolean;
  // Screen pixels per move tick when snap is enabled.
  translateSnap: number;
  // Degrees per rotation tick.
  rotateSnapDeg: number;
  // Relative factor step ratio, e.g. 0.1 = 10% of the start factor.
  scaleSnap: number;
  pivotMode: PivotMode;
  customPivot: [number, number, number];
  timing: TransformWriteTiming;
}

export const DEFAULT_GIZMO_SETTINGS: GizmoSettings = {
  space: "world",
  snapEnabled: false,
  translateSnap: 10,
  rotateSnapDeg: 10,
  scaleSnap: 0.1,
  pivotMode: "bboxCenter",
  customPivot: [0, 0, 0],
  timing: "auto",
};

const STORAGE_KEY = "usdbee_gizmo";
const PIVOT_MODES: PivotMode[] = ["bboxCenter", "primOrigin", "custom"];
const TIMINGS: TransformWriteTiming[] = ["auto", "default", "playhead"];

export function parseSnapValue(raw: string, fallback: number): number {
  const trimmed = raw.trim();
  if (trimmed === "") return fallback;
  const value = Number(trimmed);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function parseFiniteNumber(raw: string, fallback: number): number {
  const trimmed = raw.trim();
  if (trimmed === "") return fallback;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : fallback;
}

export function snapFieldValues(s: {
  snapEnabled: boolean;
  translateSnap: number;
  rotateSnapDeg: number;
  scaleSnap: number;
}): { translationSnap: number; rotationSnap: number; scaleSnap: number } {
  if (!s.snapEnabled) return { translationSnap: 0, rotationSnap: 0, scaleSnap: 0 };
  return {
    translationSnap: s.translateSnap,
    rotationSnap: (s.rotateSnapDeg * Math.PI) / 180,
    scaleSnap: s.scaleSnap,
  };
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function freshDefaults(): GizmoSettings {
  return {
    ...DEFAULT_GIZMO_SETTINGS,
    customPivot: [...DEFAULT_GIZMO_SETTINGS.customPivot] as [number, number, number],
  };
}

export function loadGizmoSettings(storage?: Pick<Storage, "getItem">): GizmoSettings {
  try {
    const s = storage ?? globalThis.localStorage;
    const raw = s?.getItem(STORAGE_KEY);
    if (!raw) return freshDefaults();
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return freshDefaults();
    const data = parsed as Record<string, unknown>;
    const space: GizmoSpace = data.space === "local" ? "local" : "world";
    const snapEnabled =
      typeof data.snapEnabled === "boolean" ? data.snapEnabled : DEFAULT_GIZMO_SETTINGS.snapEnabled;
    const translateSnap = positiveNumber(data.translateSnap, DEFAULT_GIZMO_SETTINGS.translateSnap);
    const rotateSnapDeg = positiveNumber(data.rotateSnapDeg, DEFAULT_GIZMO_SETTINGS.rotateSnapDeg);
    const scaleSnap = positiveNumber(data.scaleSnap, DEFAULT_GIZMO_SETTINGS.scaleSnap);
    const pivotMode = PIVOT_MODES.includes(data.pivotMode as PivotMode)
      ? (data.pivotMode as PivotMode)
      : DEFAULT_GIZMO_SETTINGS.pivotMode;
    const customPivot =
      readableVec3(data.customPivot) ?? ([...DEFAULT_GIZMO_SETTINGS.customPivot] as [number, number, number]);
    const timing = TIMINGS.includes(data.timing as TransformWriteTiming)
      ? (data.timing as TransformWriteTiming)
      : DEFAULT_GIZMO_SETTINGS.timing;
    return { space, snapEnabled, translateSnap, rotateSnapDeg, scaleSnap, pivotMode, customPivot, timing };
  } catch {
    return freshDefaults();
  }
}

export function loadPinnedGizmoSettings(storage?: Pick<Storage, "getItem">): GizmoSettings {
  const base = loadGizmoSettings(storage);
  // Legacy blobs stored world-unit translateSnap (old pin default 1) and pinned rotateSnapDeg 15.
  const legacySnap = base.translateSnap < 2;
  const translateSnap =
    Number.isFinite(base.translateSnap) && base.translateSnap >= 2
      ? Math.min(100, base.translateSnap)
      : DEFAULT_GIZMO_SETTINGS.translateSnap;
  const rotateSnapDeg =
    Number.isFinite(base.rotateSnapDeg) &&
    base.rotateSnapDeg >= 1 &&
    base.rotateSnapDeg <= 90 &&
    !(legacySnap && base.rotateSnapDeg === 15)
      ? base.rotateSnapDeg
      : DEFAULT_GIZMO_SETTINGS.rotateSnapDeg;
  const scaleSnap =
    Number.isFinite(base.scaleSnap) && base.scaleSnap > 0 && base.scaleSnap < 1
      ? base.scaleSnap
      : DEFAULT_GIZMO_SETTINGS.scaleSnap;
  return {
    ...base,
    translateSnap,
    rotateSnapDeg,
    scaleSnap,
    pivotMode: DEFAULT_GIZMO_SETTINGS.pivotMode,
    customPivot: [...DEFAULT_GIZMO_SETTINGS.customPivot] as [number, number, number],
    timing: DEFAULT_GIZMO_SETTINGS.timing,
  };
}

function readableVec3(value: unknown): [number, number, number] | null {
  if (!Array.isArray(value) || value.length !== 3) return null;
  if (!value.every((v) => typeof v === "number" && Number.isFinite(v))) return null;
  return [value[0], value[1], value[2]];
}

export function saveGizmoSettings(settings: GizmoSettings, storage?: Pick<Storage, "setItem">): boolean {
  try {
    const s = storage ?? globalThis.localStorage;
    s.setItem(STORAGE_KEY, JSON.stringify(settings));
    return true;
  } catch {
    return false;
  }
}

function meanOrigin(matrices: number[][]): [number, number, number] {
  if (matrices.length === 0) return [0, 0, 0];
  let x = 0;
  let y = 0;
  let z = 0;
  for (const m of matrices) {
    x += m[12] ?? 0;
    y += m[13] ?? 0;
    z += m[14] ?? 0;
  }
  return [x / matrices.length, y / matrices.length, z / matrices.length];
}

export function computePivotWorld(
  mode: PivotMode,
  sceneWorldMatrices: number[][],
  customPivot: [number, number, number],
  fallbackBBoxCenter: number[] | null,
): number[] {
  if (mode === "custom") return [...customPivot];
  if (mode === "primOrigin") {
    if (sceneWorldMatrices.length === 0) return fallbackBBoxCenter ? [...fallbackBBoxCenter] : [0, 0, 0];
    return meanOrigin(sceneWorldMatrices);
  }
  if (fallbackBBoxCenter) return [...fallbackBBoxCenter];
  return meanOrigin(sceneWorldMatrices);
}
