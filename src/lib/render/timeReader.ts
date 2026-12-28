let readTime: () => number | null = () => null;

export function setStageTimeReader(fn: () => number | null): void {
  readTime = fn;
}

export function readStageTime(): number | null {
  return readTime();
}
