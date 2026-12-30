import { describe, expect, it } from "vitest";
import * as gizmoSettingsNs from "./gizmoSettings";

import {
  DEFAULT_GIZMO_SETTINGS,
  computePivotWorld,
  loadGizmoSettings,
  parseFiniteNumber,
  parseSnapValue,
  saveGizmoSettings,
  snapFieldValues,
} from "./gizmoSettings";

function identityWithTranslation(x: number, y: number, z: number): number[] {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
}

describe("gizmoSettings parsing helpers", () => {
  it("parseSnapValue accepts only finite positive numbers", () => {
    expect(parseSnapValue("0.5", 1)).toBe(0.5);
    expect(parseSnapValue("0", 1)).toBe(1);
    expect(parseSnapValue("-2", 1)).toBe(1);
    expect(parseSnapValue("abc", 1)).toBe(1);
    expect(parseSnapValue("Infinity", 1)).toBe(1);
  });

  it("parseFiniteNumber accepts finite numbers including negatives", () => {
    expect(parseFiniteNumber("-2.5", 0)).toBe(-2.5);
    expect(parseFiniteNumber("abc", 7)).toBe(7);
    expect(parseFiniteNumber("NaN", 7)).toBe(7);
  });

  it("snapFieldValues zeroes snaps when disabled and converts degrees when enabled", () => {
    expect(
      snapFieldValues({ snapEnabled: false, translateSnap: 2, rotateSnapDeg: 30, scaleSnap: 0.5 }),
    ).toEqual({ translationSnap: 0, rotationSnap: 0, scaleSnap: 0 });
    const enabled = snapFieldValues({
      snapEnabled: true,
      translateSnap: 2,
      rotateSnapDeg: 30,
      scaleSnap: 0.5,
    });
    expect(enabled.translationSnap).toBe(2);
    expect(enabled.rotationSnap).toBeCloseTo(Math.PI / 6);
    expect(enabled.scaleSnap).toBe(0.5);
  });
});

describe("gizmoSettings defaults and persistence", () => {
  it("exposes the spec default settings", () => {
    expect(DEFAULT_GIZMO_SETTINGS).toEqual({
      space: "world",
      snapEnabled: false,
      translateSnap: 10,
      rotateSnapDeg: 10,
      scaleSnap: 0.1,
      pivotMode: "bboxCenter",
      customPivot: [0, 0, 0],
      timing: "auto",
    });
  });

  it("loadGizmoSettings returns a fresh default copy when storage is empty", () => {
    const loaded = loadGizmoSettings({ getItem: () => null });
    expect(loaded).toEqual(DEFAULT_GIZMO_SETTINGS);
    expect(loaded).not.toBe(DEFAULT_GIZMO_SETTINGS);
    expect(loaded.customPivot).not.toBe(DEFAULT_GIZMO_SETTINGS.customPivot);
  });

  it("loadGizmoSettings falls back to defaults on corrupted JSON or throwing storage", () => {
    expect(loadGizmoSettings({ getItem: () => "{broken" })).toEqual(DEFAULT_GIZMO_SETTINGS);
    expect(loadGizmoSettings({ getItem: () => "null" })).toEqual(DEFAULT_GIZMO_SETTINGS);
    expect(
      loadGizmoSettings({
        getItem: () => {
          throw new Error("denied");
        },
      }),
    ).toEqual(DEFAULT_GIZMO_SETTINGS);
  });

  it("loadGizmoSettings merges valid partial fields with defaults", () => {
    const loaded = loadGizmoSettings({
      getItem: () =>
        JSON.stringify({
          space: "local",
          snapEnabled: true,
          pivotMode: "primOrigin",
          timing: "playhead",
        }),
    });
    expect(loaded).toEqual({
      ...DEFAULT_GIZMO_SETTINGS,
      space: "local",
      snapEnabled: true,
      pivotMode: "primOrigin",
      timing: "playhead",
    });
  });

  it("loadGizmoSettings validates each field independently", () => {
    const cases: [string, Record<string, unknown>, Record<string, unknown>][] = [
      ["space", { space: "weird" }, { space: DEFAULT_GIZMO_SETTINGS.space }],
      ["snapEnabled", { snapEnabled: "yes" }, { snapEnabled: DEFAULT_GIZMO_SETTINGS.snapEnabled }],
      ["translateSnap", { translateSnap: -1 }, { translateSnap: DEFAULT_GIZMO_SETTINGS.translateSnap }],
      ["rotateSnapDeg", { rotateSnapDeg: 0 }, { rotateSnapDeg: DEFAULT_GIZMO_SETTINGS.rotateSnapDeg }],
      ["scaleSnap", { scaleSnap: "big" }, { scaleSnap: DEFAULT_GIZMO_SETTINGS.scaleSnap }],
      ["pivotMode", { pivotMode: "bad" }, { pivotMode: DEFAULT_GIZMO_SETTINGS.pivotMode }],
      ["customPivot", { customPivot: [1, 2] }, { customPivot: DEFAULT_GIZMO_SETTINGS.customPivot }],
      ["timing", { timing: "nope" }, { timing: DEFAULT_GIZMO_SETTINGS.timing }],
    ];
    for (const [, patch, expected] of cases) {
      const loaded = loadGizmoSettings({ getItem: () => JSON.stringify(patch) });
      expect(loaded).toEqual({ ...DEFAULT_GIZMO_SETTINGS, ...expected });
    }
  });

  it("saveGizmoSettings writes the settings blob under usdbee_gizmo", () => {
    const calls: [string, string][] = [];
    const ok = saveGizmoSettings(DEFAULT_GIZMO_SETTINGS, {
      setItem: (key, value) => {
        calls.push([key, value]);
      },
    });
    expect(ok).toBe(true);
    expect(calls.length).toBe(1);
    expect(calls[0][0]).toBe("usdbee_gizmo");
    expect(JSON.parse(calls[0][1])).toEqual(DEFAULT_GIZMO_SETTINGS);
  });

  it("saveGizmoSettings returns false when storage throws", () => {
    const ok = saveGizmoSettings(DEFAULT_GIZMO_SETTINGS, {
      setItem: () => {
        throw new Error("quota");
      },
    });
    expect(ok).toBe(false);
  });

  it("loads and saves without injected storage in plain Node without throwing", () => {
    let loaded: unknown;
    let saved: unknown;
    expect(() => {
      loaded = loadGizmoSettings();
      saved = saveGizmoSettings(DEFAULT_GIZMO_SETTINGS);
    }).not.toThrow();
    expect(
      (loaded as { space: string }).space === "world" || (loaded as { space: string }).space === "local",
    ).toBe(true);
    expect(typeof saved).toBe("boolean");
  });
});

function loadPinned(storage?: Pick<Storage, "getItem">): Record<string, unknown> {
  const ns = gizmoSettingsNs as unknown as {
    loadPinnedGizmoSettings?: (s?: Pick<Storage, "getItem">) => Record<string, unknown>;
  };
  if (typeof ns.loadPinnedGizmoSettings !== "function") {
    throw new TypeError("loadPinnedGizmoSettings is not a function");
  }
  return ns.loadPinnedGizmoSettings(storage);
}

describe("loadPinnedGizmoSettings", () => {
  it("keeps space, snapEnabled and custom snap steps but pins hidden pivot, timing settings", () => {
    const storage = {
      getItem: (_key: string) =>
        JSON.stringify({
          space: "local",
          snapEnabled: true,
          translateSnap: 99,
          rotateSnapDeg: 3,
          scaleSnap: 0.5,
          pivotMode: "custom",
          customPivot: [7, 8, 9],
          timing: "playhead",
        }),
    };
    expect(loadPinned(storage)).toEqual({
      space: "local",
      snapEnabled: true,
      translateSnap: 99,
      rotateSnapDeg: 3,
      scaleSnap: 0.5,
      pivotMode: "bboxCenter",
      customPivot: [0, 0, 0],
      timing: "auto",
    });
  });

  it("defaults to world axes and snap off when storage is empty", () => {
    expect(loadPinned({ getItem: () => null })).toEqual({
      space: "world",
      snapEnabled: false,
      translateSnap: 10,
      rotateSnapDeg: 10,
      scaleSnap: 0.1,
      pivotMode: "bboxCenter",
      customPivot: [0, 0, 0],
      timing: "auto",
    });
  });

  it("migrates legacy world-unit snap blobs once and keeps custom pixel-era rotate settings", () => {
    const legacyDefault = loadPinned({
      getItem: () => JSON.stringify({ translateSnap: 1, rotateSnapDeg: 15, scaleSnap: 0.1 }),
    });
    expect(legacyDefault.translateSnap).toBe(10);
    expect(legacyDefault.rotateSnapDeg).toBe(10);
    expect(legacyDefault.scaleSnap).toBe(0.1);

    const legacySmall = loadPinned({
      getItem: () => JSON.stringify({ translateSnap: 0.5, rotateSnapDeg: 15 }),
    });
    expect(legacySmall.translateSnap).toBe(10);
    expect(legacySmall.rotateSnapDeg).toBe(10);

    const pixelEra = loadPinned({
      getItem: () => JSON.stringify({ translateSnap: 20, rotateSnapDeg: 15 }),
    });
    expect(pixelEra.translateSnap).toBe(20);
    expect(pixelEra.rotateSnapDeg).toBe(15);
  });

  it("round-trips custom slider snap steps through saveGizmoSettings and loadPinnedGizmoSettings", () => {
    let stored: string | null = null;
    const storage: {
      getItem(key: string): string | null;
      setItem(key: string, value: string): void;
    } = {
      getItem: () => stored,
      setItem: (_key: string, value: string) => {
        stored = value;
      },
    };
    saveGizmoSettings(
      {
        ...DEFAULT_GIZMO_SETTINGS,
        translateSnap: 24,
        rotateSnapDeg: 25,
        scaleSnap: 0.15,
        pivotMode: "custom",
        timing: "playhead",
      },
      storage,
    );
    const loaded = loadPinned(storage);
    expect(loaded.translateSnap).toBe(24);
    expect(loaded.rotateSnapDeg).toBe(25);
    expect(loaded.scaleSnap).toBe(0.15);
    expect(loaded.pivotMode).toBe("bboxCenter");
    expect(loaded.timing).toBe("auto");
  });

  it("falls back to default snap steps for invalid or out-of-range stored values", () => {
    const outOfRange = loadPinned({
      getItem: () => JSON.stringify({ translateSnap: 500, scaleSnap: 2, rotateSnapDeg: 500 }),
    });
    expect(outOfRange.translateSnap).toBe(100);
    expect(outOfRange.scaleSnap).toBe(0.1);
    expect(outOfRange.rotateSnapDeg).toBe(10);

    const zeroed = loadPinned({
      getItem: () => JSON.stringify({ translateSnap: 0, scaleSnap: 0, rotateSnapDeg: 0 }),
    });
    expect(zeroed.translateSnap).toBe(10);
    expect(zeroed.scaleSnap).toBe(0.1);
    expect(zeroed.rotateSnapDeg).toBe(10);
  });
});

describe("computePivotWorld", () => {
  it("returns a copy of the custom pivot", () => {
    const custom: [number, number, number] = [4, 5, 6];
    const got = computePivotWorld("custom", [], custom, null);
    expect(got).toEqual([4, 5, 6]);
    expect(got).not.toBe(custom);
  });

  it("uses the bbox fallback when present, else the mean of origins", () => {
    expect(computePivotWorld("bboxCenter", [identityWithTranslation(1, 2, 3)], [0, 0, 0], [7, 8, 9])).toEqual(
      [7, 8, 9],
    );
    expect(computePivotWorld("bboxCenter", [identityWithTranslation(1, 2, 3)], [0, 0, 0], null)).toEqual([
      1, 2, 3,
    ]);
    expect(computePivotWorld("bboxCenter", [], [0, 0, 0], null)).toEqual([0, 0, 0]);
  });

  it("averages the scene origins for primOrigin and ignores fallbacks when non-empty", () => {
    const matrices = [identityWithTranslation(0, 0, 0), identityWithTranslation(4, 0, 2)];
    expect(computePivotWorld("primOrigin", matrices, [9, 9, 9], [99, 99, 99])).toEqual([2, 0, 1]);
    expect(computePivotWorld("primOrigin", [], [9, 9, 9], [99, 99, 99])).toEqual([99, 99, 99]);
    expect(computePivotWorld("primOrigin", [], [9, 9, 9], null)).toEqual([0, 0, 0]);
  });
});
