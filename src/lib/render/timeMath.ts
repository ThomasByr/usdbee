export interface TimelineViewer {
  animationProgress: number;
}

export function applyTimelineTime<V extends TimelineViewer>(
  viewer: V,
  time: number,
  start: number,
  syncAudio: (viewer: V, time: number) => void,
): void {
  viewer.animationProgress = time - start;
  syncAudio(viewer, time);
}

export function setScrubbing(viewer: { isDraggingAnim: boolean }, dragging: boolean): void {
  viewer.isDraggingAnim = dragging;
}
