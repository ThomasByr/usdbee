// Mouse-only interactions must not leave focus on overlay controls: the
// viewport's global keys (Space = camera-up, arrows = camera move) stay
// reachable only while nothing else holds focus. A focused play/mute
// button would double-act on Space; a focused slider would eat arrows.

// Buttons: a mouse click (detail > 0) blurs; keyboard activation
// (Enter/Space produce detail 0) keeps focus for a11y.
export function blurAfterMouseActivation(event: MouseEvent): void {
  if (event.detail > 0) (event.currentTarget as HTMLElement).blur();
}

// Sliders: mouseup ends a drag or track click; keyboard use never fires
// it, so no detail check is needed.
export function blurAfterPointerDrag(event: MouseEvent): void {
  (event.currentTarget as HTMLElement).blur();
}
