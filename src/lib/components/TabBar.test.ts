import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue([]) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock("#lib/state/editState.svelte.js", () => ({ editState: { dirtyLayers: [] } }));
vi.mock("#lib/state/layerTextState.svelte.js", () => ({ layerTextState: { draftDirty: false } }));
vi.mock("#lib/state/loadOrchestrator.svelte.js", () => ({
  loadOrchestrator: { openUsdFile: vi.fn(), rootFile: null },
}));

import { dragCancel, dragEnd, dragMove, dragStart, type DragState } from "./tabDrag.js";
import { tabsState } from "#lib/state/tabsState.svelte.js";

// Three 100px slots starting at x=0, 100, 200.
const rects = [
  { left: 0, width: 100 },
  { left: 100, width: 100 },
  { left: 200, width: 100 },
];

const tabRecord = {
  stage_id: 1,
  root_identifier: "/scene/bike.usda",
  root_file: "/scene/bike.usda",
  dirty_count: 0,
  stage_info: {},
  dependencies: null,
} as unknown as (typeof tabsState.stages)[number];

function record(id: number) {
  return { ...tabRecord, stage_id: id } as (typeof tabsState.stages)[number];
}

function start(overrides: Partial<Parameters<typeof dragStart>[0]> = {}): DragState | null {
  return dragStart({
    id: 1,
    button: 0,
    closeButton: false,
    stageCount: tabsState.stages.length,
    from: 0,
    clientX: 10,
    pointerId: 1,
    ...overrides,
  });
}

beforeEach(() => {
  tabsState.stages = [record(1), record(2), record(3)];
  tabsState.activeId = 1;
  tabsState.pendingCloseId = null;
});

describe("tab drag reducers", () => {
  it("does not start a drag from the close button", () => {
    expect(start({ closeButton: true })).toBeNull();
  });

  it("reorders on release past a neighbour and clears the drag", () => {
    let drag = start();
    expect(drag).not.toBeNull();

    const moved = dragMove(drag!, { clientX: 250, pointerId: 1, buttons: 1 }, () => rects);
    expect(moved.capture).toBe(true);
    drag = moved.drag!;
    expect(drag.dx).toBe(240);
    expect(drag.moved).toBe(true);
    expect(drag.to).toBe(2);

    const end = dragEnd(drag, { pointerId: 1 });
    expect(end.drag).toBeNull();
    expect(end.move).toEqual({ id: 1, to: 2 });
    if (end.move) tabsState.moveTab(end.move.id, end.move.to);

    expect(tabsState.stages.map((tab) => tab.stage_id)).toEqual([2, 3, 1]);
    expect(tabsState.activeId).toBe(1);
  });

  it("treats a press that stays under the drag threshold as a click", () => {
    const drag = start();
    const moved = dragMove(drag!, { clientX: 12, pointerId: 1, buttons: 1 }, () => rects);

    expect(moved.capture).toBe(false);
    expect(moved.drag).toEqual(drag);
    expect(moved.drag!.moved).toBe(false);

    const end = dragEnd(moved.drag, { pointerId: 1 });
    expect(end.move).toBeNull();
    expect(tabsState.stages.map((tab) => tab.stage_id)).toEqual([1, 2, 3]);
  });

  it("does not lift a lone tab", () => {
    tabsState.stages = [record(1)];
    expect(start({ stageCount: 1 })).toBeNull();
  });

  it("cancels the drag on pointercancel without reordering", () => {
    let drag = start();
    drag = dragMove(drag!, { clientX: 150, pointerId: 1, buttons: 1 }, () => rects).drag!;

    const cancelled = dragCancel(drag);
    expect(cancelled.drag).toBeNull();
    expect(cancelled.move).toBeNull();
    expect(cancelled.releasedPointerId).toBe(1);
    expect(tabsState.stages.map((tab) => tab.stage_id)).toEqual([1, 2, 3]);
  });

  it("drops a drag whose button was released off-window", () => {
    let drag = start();
    drag = dragMove(drag!, { clientX: 150, pointerId: 1, buttons: 1 }, () => rects).drag!;
    expect(drag.moved).toBe(true);

    // A bare hover: no buttons pressed, so the gesture was never released here.
    const dropped = dragMove(drag, { clientX: 160, pointerId: 1, buttons: 0 }, () => rects);
    expect(dropped.drag).toBeNull();
    expect(dropped.releasedPointerId).toBe(1);
    expect(tabsState.stages.map((tab) => tab.stage_id)).toEqual([1, 2, 3]);
  });
});

describe("tab drag start id guard", () => {
  it("rejects a non-finite id and carries a finite one", () => {
    expect(
      dragStart({
        id: Number.NaN,
        button: 0,
        closeButton: false,
        stageCount: 3,
        from: 0,
        clientX: 10,
        pointerId: 1,
      }),
    ).toBeNull();
    const drag = dragStart({
      id: 2,
      button: 0,
      closeButton: false,
      stageCount: 3,
      from: 1,
      clientX: 10,
      pointerId: 1,
    });
    expect(drag?.id).toBe(2);
  });
});
