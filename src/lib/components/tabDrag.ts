// Tab-drag maths, kept DOM-free so it unit-tests without a layout engine.

export interface TabRect {
  left: number;
  width: number;
}

// The slot whose horizontal band contains x; clamped to the strip's ends.
export function dragTargetIndex(rects: TabRect[], x: number): number {
  for (let i = 0; i < rects.length; i += 1) {
    if (x < rects[i].left + rects[i].width) return i;
  }
  return Math.max(rects.length - 1, 0);
}

// How far chip `index` slides to open the dragged tab's slot: chips between
// the dragged slot and the target slot move one slot-width, the rest stay put.
export function displacedShift(index: number, from: number, to: number, width: number): number {
  if (index === from || from === to) return 0;
  if (to > from && index > from && index <= to) return -width;
  if (to < from && index >= to && index < from) return width;
  return 0;
}

// Drag state lives on the bar, not the chips: the chips move in the DOM on
// commit, the bar does not, so pointer capture cannot be lost to a reorder.
export interface DragState {
  id: number;
  from: number;
  startX: number;
  pointerId: number;
  dx: number;
  // Measured when the drag starts, pre-transform: live re-measuring would
  // feed the animation back into the maths.
  rects: TabRect[];
  to: number;
  moved: boolean;
}

// Below this many pixels the gesture is a click, not a drag.
export const DRAG_THRESHOLD = 4;

export interface DragStartInput {
  id: number;
  button: number;
  closeButton: boolean;
  stageCount: number;
  from: number;
  clientX: number;
  pointerId: number;
}

export function dragStart(input: DragStartInput): DragState | null {
  if (!Number.isFinite(input.id)) return null;
  if (input.button !== 0) return null;
  if (input.closeButton) return null;
  if (input.stageCount < 2) return null;
  if (input.from === -1) return null;
  return {
    id: input.id,
    from: input.from,
    startX: input.clientX,
    pointerId: input.pointerId,
    dx: 0,
    rects: [],
    to: input.from,
    moved: false,
  };
}

export interface DragMoveResult {
  drag: DragState | null;
  capture: boolean;
  releasedPointerId: number | null;
}

export function dragMove(
  drag: DragState,
  event: { clientX: number; pointerId: number; buttons: number },
  measureRects: () => TabRect[],
): DragMoveResult {
  // The release happened off-window and its pointerup never arrived: drop the
  // gesture instead of resuming it on the next hover.
  if (event.buttons === 0) {
    if (event.pointerId === drag.pointerId) {
      return { drag: null, capture: false, releasedPointerId: drag.pointerId };
    }
    return { drag, capture: false, releasedPointerId: null };
  }
  const dx = event.clientX - drag.startX;
  // Capture only once this is a drag: capturing on pointerdown retargets the
  // pointerup, and the click with it, so a plain click would stop activating.
  if (!drag.moved) {
    if (Math.abs(dx) < DRAG_THRESHOLD) {
      return { drag, capture: false, releasedPointerId: null };
    }
    const rects = measureRects();
    return {
      drag: { ...drag, rects, moved: true, dx, to: dragTargetIndex(rects, event.clientX) },
      capture: true,
      releasedPointerId: null,
    };
  }
  return {
    drag: { ...drag, dx, to: dragTargetIndex(drag.rects, event.clientX) },
    capture: false,
    releasedPointerId: null,
  };
}

export interface DragEndResult {
  drag: DragState | null;
  move: { id: number; to: number } | null;
  releasedPointerId: number | null;
}

export function dragEnd(drag: DragState | null, event: { pointerId: number }): DragEndResult {
  if (!drag || event.pointerId !== drag.pointerId) {
    return { drag, move: null, releasedPointerId: null };
  }
  return {
    drag: null,
    move: drag.moved ? { id: drag.id, to: drag.to } : null,
    releasedPointerId: drag.pointerId,
  };
}

export function dragCancel(drag: DragState | null): DragEndResult {
  if (!drag) return { drag: null, move: null, releasedPointerId: null };
  return { drag: null, move: null, releasedPointerId: drag.pointerId };
}
