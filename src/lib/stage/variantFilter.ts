import type { PrimVariantSets, VariantSetInfo } from "./types";

export type ModalOption = { value: string | null; label: string };
export type VisibleSet = { set: VariantSetInfo; options: ModalOption[] };
export type VisiblePrim = { path: string; sets: VisibleSet[] };

export function keyOf(path: string, setName: string): string {
  return `${path}\u0000${setName}`;
}

export function optionsOf(set: VariantSetInfo): ModalOption[] {
  return [{ value: null, label: "(none)" }, ...set.options.map((value) => ({ value, label: value }))];
}

export function selectedIndex(options: ModalOption[], set: VariantSetInfo): number {
  const index = options.findIndex((option) => option.value === (set.authored_selection ?? null));
  return index >= 0 ? index : 0;
}

export function buildVisiblePrims(inventory: PrimVariantSets[], rawFilter: string): VisiblePrim[] {
  const query = rawFilter.trim().toLowerCase();
  const result: VisiblePrim[] = [];
  for (const entry of inventory) {
    const pathMatch = query.length > 0 && entry.path.toLowerCase().includes(query);
    const sets: VisibleSet[] = [];
    for (const set of entry.sets) {
      const allOptions = optionsOf(set);
      if (query.length === 0 || pathMatch || set.name.toLowerCase().includes(query)) {
        sets.push({ set, options: allOptions });
        continue;
      }
      const selectedValue = set.authored_selection ?? null;
      const hasMatch = allOptions.some((option) => option.label.toLowerCase().includes(query));
      const options = allOptions.filter(
        (option) =>
          option.label.toLowerCase().includes(query) || (hasMatch && option.value === selectedValue),
      );
      if (options.length > 0) sets.push({ set, options });
    }
    if (query.length === 0 || pathMatch || sets.length > 0) {
      result.push({ path: entry.path, sets });
    }
  }
  return result;
}

export function isRootPrim(path: string): boolean {
  return path.split("/").filter(Boolean).length <= 1;
}

export function defaultExpanded(path: string, query: string): boolean {
  return query.length > 0 || isRootPrim(path);
}

export function isExpanded(path: string, query: string, overrides: Record<string, boolean>): boolean {
  const override = overrides[path];
  if (override !== undefined) return override;
  return defaultExpanded(path, query);
}

export function toggleSection(
  path: string,
  query: string,
  overrides: Record<string, boolean>,
): Record<string, boolean> {
  return { ...overrides, [path]: !isExpanded(path, query, overrides) };
}

// Entering or leaving a filter resets manual toggles so matches expand and
// clearing returns to the default expansion.
export function resetOverridesOnFilterChange(
  overrides: Record<string, boolean>,
  previousQuery: string,
  nextQuery: string,
): Record<string, boolean> {
  const wasFiltering = previousQuery.length > 0;
  const nowFiltering = nextQuery.trim().length > 0;
  return wasFiltering !== nowFiltering ? {} : overrides;
}

export function nextOptionIndex(
  key: string,
  index: number,
  count: number,
  isDisabled: (index: number) => boolean = () => false,
): number | null {
  const forward = key === "ArrowDown" || key === "ArrowRight";
  const backward = key === "ArrowUp" || key === "ArrowLeft";
  if (!forward && !backward && key !== "Home" && key !== "End") return null;
  const findEnabled = (start: number, step: number) => {
    for (let i = 0; i < count; i++) {
      const candidate = (((start + step * i) % count) + count) % count;
      if (!isDisabled(candidate)) return candidate;
    }
    return null;
  };
  if (key === "Home") return findEnabled(0, 1);
  if (key === "End") return findEnabled(count - 1, -1);
  return findEnabled(index + (forward ? 1 : -1), forward ? 1 : -1);
}
