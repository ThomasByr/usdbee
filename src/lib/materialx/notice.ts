// One compact Stage-messages line for the material bindings the channel path
// only approximates (materialx/resolve.ts::MtlxResolution.ignored): the count,
// the node types and inputs it could not draw, and which materials they were.
export interface MtlxIgnoredEntry {
  material: string;
  ignored: string[];
}

// Keeps the line readable in the dialog: three names and three node types,
// then an ellipsis — the wording the "files skipped" notice uses.
const MAX_LISTED = 3;

export function formatMtlxNotice(entries: MtlxIgnoredEntry[]): string | null {
  const materials = [...new Set(entries.map((entry) => entry.material))].sort();
  const types = [...new Set(entries.flatMap((entry) => entry.ignored))].sort();
  if (materials.length === 0 || types.length === 0) return null;
  const noun = materials.length === 1 ? "material" : "materials";
  return `${materials.length} MaterialX ${noun} approximated (${summarize(types)}): ${summarize(materials)}`;
}

function summarize(names: string[]): string {
  const listed = names.slice(0, MAX_LISTED).join(", ");
  return names.length > MAX_LISTED ? `${listed}, …` : listed;
}
