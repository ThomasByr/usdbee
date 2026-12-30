// Pure multi-selection rules shared by the viewport picker, the hierarchy
// tree and stageState. No runes or stores.

export function nextSelectionPaths(current: string[], clicked: string | null, additive: boolean): string[] {
  if (!clicked) return [];
  if (!additive) return [clicked];
  return toggleSelectionPath(current, null, clicked).paths;
}

export function toggleSelectionPath(
  current: string[],
  currentPrimary: string | null,
  clicked: string,
): { paths: string[]; primary: string | null } {
  if (current.includes(clicked)) {
    const paths = current.filter((p) => p !== clicked);
    const primary =
      currentPrimary === clicked || currentPrimary === null || !paths.includes(currentPrimary)
        ? (paths[paths.length - 1] ?? null)
        : currentPrimary;
    return { paths, primary };
  }
  return { paths: [...current, clicked], primary: clicked };
}
