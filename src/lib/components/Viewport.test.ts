// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { applyTimelineTime, setScrubbing } from "#lib/render/timeMath.js";
import { toPlayheadOffset } from "#lib/render/renderState.svelte.js";

describe("timeMath", () => {
  it("follows a stage time written without a driver tick", () => {
    const viewer = { animationProgress: 0, isDraggingAnim: false };
    const syncAudio = vi.fn();

    applyTimelineTime(viewer, 40, 10, syncAudio);

    expect(viewer.animationProgress).toBe(30);
    expect(viewer.animationProgress).toBe(toPlayheadOffset(40, 10));
    expect(syncAudio).toHaveBeenCalledWith(viewer, 40);
  });

  it("clears the drag flag when the drag is lost", () => {
    const viewer = { animationProgress: 0, isDraggingAnim: false };

    setScrubbing(viewer, true);
    expect(viewer.isDraggingAnim).toBe(true);

    setScrubbing(viewer, false);
    expect(viewer.isDraggingAnim).toBe(false);
  });
});
