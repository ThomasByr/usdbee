import { describe, expect, it } from "vitest";
import type { LayerInfo } from "#lib/stage/types.js";
import {
  buildLayerSaveRequests,
  isLayerSavable,
  isUsdaPath,
  isUsdzPath,
  mergeDefaultSavePaths,
} from "#lib/stage/saveRequests.js";

function layer(identifier: string, isSession = false): LayerInfo {
  return { identifier, original_path: isSession ? null : identifier, is_session: isSession };
}

describe("saveRequests", () => {
  it("builds trimmed requests for regular layers in dirty order", () => {
    const dirty = [layer("/scene/root.usda"), layer("/scene/props.usdc"), layer("/scene/extra.usd")];
    const paths: Record<string, string> = {
      "/scene/root.usda": " /scene/root.usda ",
      "/scene/props.usdc": "/scene/props.usdc",
      "/scene/extra.usd": "/scene/extra.usd",
    };
    expect(buildLayerSaveRequests(dirty, paths)).toEqual([
      { identifier: "/scene/root.usda", path: "/scene/root.usda" },
      { identifier: "/scene/props.usdc", path: "/scene/props.usdc" },
      { identifier: "/scene/extra.usd", path: "/scene/extra.usd" },
    ]);
  });

  it("requires session layers to save to a new .usda path", () => {
    const session = layer("session-layer", true);
    expect(isLayerSavable(session, "")).toBe(false);
    expect(isLayerSavable(session, "/tmp/session.usdc")).toBe(false);
    expect(isLayerSavable(session, "/tmp/session.usd")).toBe(false);
    expect(isLayerSavable(session, "/tmp/session.usda")).toBe(true);
    expect(isLayerSavable(session, "/tmp/SESSION.USDA")).toBe(true);
  });

  it("excludes empty and whitespace-only paths", () => {
    const dirty = [layer("/scene/empty.usda"), layer("/scene/blank.usda"), layer("/scene/ok.usda")];
    const paths: Record<string, string> = {
      "/scene/empty.usda": "",
      "/scene/blank.usda": "   ",
      "/scene/ok.usda": "/scene/ok.usda",
    };
    expect(buildLayerSaveRequests(dirty, paths)).toEqual([
      { identifier: "/scene/ok.usda", path: "/scene/ok.usda" },
    ]);
  });

  it("passes existing layer paths through unchanged and defaults missing entries to empty", () => {
    const dirty = [layer("/scene/root.usda"), layer("/scene/missing.usda")];
    const paths: Record<string, string> = { "/scene/root.usda": "/moved/root.usda" };
    expect(buildLayerSaveRequests(dirty, paths)).toEqual([
      { identifier: "/scene/root.usda", path: "/moved/root.usda" },
    ]);
    expect(isLayerSavable(dirty[1], "")).toBe(false);
  });

  it("recognises usda and usdz suffixes case-insensitively", () => {
    expect(isUsdaPath("/tmp/a.usda")).toBe(true);
    expect(isUsdaPath("/tmp/a.USDA")).toBe(true);
    expect(isUsdaPath("/tmp/a.usdc")).toBe(false);
    expect(isUsdzPath("/tmp/a.usdz")).toBe(true);
    expect(isUsdzPath("/tmp/a.USDZ")).toBe(true);
    expect(isUsdzPath("/tmp/a.usda")).toBe(false);
  });

  it("merges defaults without clobbering user-typed overrides", () => {
    const regular = layer("/scene/root.usda");
    const session = layer("session-layer", true);
    const late: LayerInfo = {
      identifier: "/scene/late.usda",
      original_path: "/scene/original-late.usda",
      is_session: false,
    };
    const merged = mergeDefaultSavePaths([regular, session, late], {
      [regular.identifier]: "/typed/root.usda",
    });
    expect(merged[regular.identifier]).toBe("/typed/root.usda");
    expect(merged[session.identifier]).toBe("");
    expect(merged[late.identifier]).toBe("/scene/original-late.usda");
    expect(mergeDefaultSavePaths([], {})).toEqual({});
  });

  it("handles missing paths without throwing", () => {
    const regular = layer("/scene/root.usda");
    expect(isLayerSavable(regular, undefined)).toBe(false);
    expect(buildLayerSaveRequests([regular], {})).toEqual([]);
    expect(isUsdaPath(undefined)).toBe(false);
    expect(isUsdzPath(undefined)).toBe(false);
  });
});
