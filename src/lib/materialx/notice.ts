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

// The documents the resolver could not read or parse: a separate line, so an
// approximation never hides a binding that renders gray for lack of a file.
export function formatMtlxFailureNotice(failed: string[]): string | null {
  const documents = [...new Set(failed)].sort();
  if (documents.length === 0) return null;
  const noun = documents.length === 1 ? "document" : "documents";
  return `${documents.length} MaterialX ${noun} could not be read: ${summarize(documents)}`;
}

// A material the classifier sent to the generator, kept on the channel path
// because a declared uniform had no value: the line names the material and the
// missing uniform, so the document can be fixed instead of guessed at.
export function formatMtlxDowngradeNotice(entries: { material: string; reason: string }[]): string | null {
  const materials = [...new Set(entries.map((entry) => entry.material))].sort();
  const reasons = [...new Set(entries.map((entry) => entry.reason))].sort();
  if (materials.length === 0) return null;
  const noun = materials.length === 1 ? "material" : "materials";
  return `${materials.length} MaterialX ${noun} kept on the channel approximation (${summarize(reasons)}): ${summarize(materials)}`;
}

function summarize(names: string[]): string {
  const listed = names.slice(0, MAX_LISTED).join(", ");
  return names.length > MAX_LISTED ? `${listed}, …` : listed;
}
