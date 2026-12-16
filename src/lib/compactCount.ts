const UNITS = ["", "K", "M", "B", "T"] as const;

export function formatCompactCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n < 1000) return String(n);
  let scaled = n;
  let unit = 0;
  while (scaled >= 1000 && unit < UNITS.length - 1) {
    scaled /= 1000;
    unit++;
  }
  let text = scaled.toFixed(1);
  // A value like 999950 rounds to "1000.0K": carry it into the next unit.
  if (Number(text) >= 1000 && unit < UNITS.length - 1) {
    unit++;
    text = (Number(text) / 1000).toFixed(1);
  }
  return `${text.replace(/\.0$/, "")}${UNITS[unit]}`;
}
