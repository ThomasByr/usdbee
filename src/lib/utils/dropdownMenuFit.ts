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
  const spaceRight = innerRight - triggerLeft;
  const spaceLeft = triggerRight - innerLeft;

  if (desired <= spaceRight) return { alignRight: false, maxWidth: Math.ceil(desired) };
  if (desired <= spaceLeft) return { alignRight: true, maxWidth: Math.ceil(desired) };

  return {
    alignRight: spaceLeft > spaceRight,
    maxWidth: Math.ceil(Math.max(triggerWidth, Math.min(desired, Math.max(spaceLeft, spaceRight)))),
  };
}
