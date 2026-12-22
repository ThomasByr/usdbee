export interface ContentBoxBoundsInput {
  left: number;
  right: number;
  borderLeft: number;
  borderRight: number;
  paddingLeft: number;
  paddingRight: number;
  scrollbarWidth: number;
}

export function contentBoxBounds({
  left,
  right,
  borderLeft,
  borderRight,
  paddingLeft,
  paddingRight,
  scrollbarWidth,
}: ContentBoxBoundsInput): { left: number; right: number } {
  const contentLeft = left + borderLeft + paddingLeft;
  return {
    left: contentLeft,
    right: Math.max(contentLeft, right - borderRight - Math.max(0, scrollbarWidth) - paddingRight),
  };
}

export interface FitDropdownMenuInput {
  triggerLeft: number;
  triggerRight: number;
  boundsLeft: number;
  boundsRight: number;
  desiredWidth: number;
  margin?: number;
}

export interface FitDropdownMenuResult {
  alignRight: boolean;
  maxWidth: number;
}

export function fitDropdownMenu({
  triggerLeft,
  triggerRight,
  boundsLeft,
  boundsRight,
  desiredWidth,
  margin = 8,
}: FitDropdownMenuInput): FitDropdownMenuResult {
  const innerLeft = boundsLeft + margin;
  const innerRight = boundsRight - margin;
  const triggerWidth = triggerRight - triggerLeft;
  const desired = Math.max(triggerWidth, desiredWidth);

  if (desired <= triggerWidth) {
    return { alignRight: false, maxWidth: Math.ceil(desired) };
  }

  // Widen toward the side with more room, keeping the opposite edge aligned.
  const spaceLeft = triggerRight - innerLeft;
  const spaceRight = innerRight - triggerLeft;
  const availableWidth = Math.max(spaceLeft, spaceRight);

  return {
    alignRight: spaceLeft >= spaceRight,
    maxWidth: Math.ceil(Math.max(triggerWidth, Math.min(desired, availableWidth))),
  };
}
