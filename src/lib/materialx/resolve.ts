// Resolves the bindings whose `material:binding` points into a MaterialX
// document (types.ts::MtlxSource): one read and one parse per document path,
// mapped per material name onto the preview surface the renderer already
// consumes. Fail-soft: a document that cannot be read or parsed leaves the
// backend's answer (gray) in place and is warned once per file.
//
// The channel path is the only renderer here; the fidelity setting and the
// generated path arrive later, so the classifier runs in "channels".

import type { MaterialInfo } from "../stage/types";
import { classifyDocument } from "./classify";
import { loadMtlxCore } from "./core";
import { readDocument, type MtlxMaterial } from "./document";
import { mapToPreviewSurface } from "./surfaceMapping";

export interface MtlxResolution {
  resolved: MaterialInfo[];
  // One entry per material that lost a node type or an input, for the notice.
  ignored: { material: string; ignored: string[] }[];
}

export interface MtlxResolverDeps {
  // The document text for a file path (wired to get_mtlx_document).
  fetchDocument: (filePath: string) => Promise<string>;
  // The vendored bindings are served from /materialx/ in the app; a test
  // passes a file URL of the same pair, like core.test.ts does.
  coreUrl?: string;
}

// One read and parse per document path. The promise is cached so two materials
// of one file share both; a rejection is evicted so one transient failure does
// not poison every later load (the rule core.ts follows).
const documents = new Map<string, Promise<MtlxMaterial[]>>();

function readMaterials(filePath: string, deps: MtlxResolverDeps): Promise<MtlxMaterial[]> {
  let materials = documents.get(filePath);
  if (!materials) {
    const baseDir = documentDir(filePath);
    materials = Promise.all([deps.fetchDocument(filePath), loadMtlxCore(deps.coreUrl)])
      .then(([text, core]) => readDocument(core, text, baseDir))
      .catch((error: unknown) => {
        documents.delete(filePath);
        console.warn(`usdbee: cannot read MaterialX document ${filePath}:`, error);
        throw error;
      });
    documents.set(filePath, materials);
  }
  return materials;
}

// Called at the start of every scene load, beside the texture cache: a
// document edited on disk must not keep the first parse for the session.
export function clearMtlxCache(): void {
  documents.clear();
}

export async function applyMtlxResolution(
  infos: MaterialInfo[],
  deps: MtlxResolverDeps,
): Promise<MtlxResolution> {
  // One call per distinct file per resolution, so a single batch never reads
  // the same document twice, not even after its first read failed.
  const perFile = new Map<string, Promise<MtlxMaterial[] | null>>();
  const materialsFor = (filePath: string): Promise<MtlxMaterial[] | null> => {
    let materials = perFile.get(filePath);
    if (!materials) {
      materials = readMaterials(filePath, deps).catch(() => null); // warned already
      perFile.set(filePath, materials);
    }
    return materials;
  };

  const ignored = new Map<string, { material: string; names: Set<string> }>();
  const resolved: MaterialInfo[] = [];
  for (const info of infos) {
    resolved.push(await resolveInfo(info, materialsFor, ignored));
  }
  return {
    resolved,
    ignored: [...ignored.values()]
      .map((entry) => ({ material: entry.material, ignored: [...entry.names].sort() }))
      .sort((a, b) => a.material.localeCompare(b.material)),
  };
}

async function resolveInfo(
  info: MaterialInfo,
  materialsFor: (filePath: string) => Promise<MtlxMaterial[] | null>,
  ignored: Map<string, { material: string; names: Set<string> }>,
): Promise<MaterialInfo> {
  const source = info.mtlx_source;
  if (!source) return info;

  const materials = await materialsFor(source.file_path);
  if (!materials) return info; // unreadable document: keep the gray material
  const material = materials.find((candidate) => candidate.name === source.material_name);
  if (!material) {
    console.warn(`usdbee: ${source.file_path} has no material ${source.material_name}`);
    return info;
  }

  const mapping = mapToPreviewSurface(material, documentDir(source.file_path));
  const unrepresented = new Set([...classifyDocument(material, "channels").ignored, ...mapping.ignored]);
  if (unrepresented.size > 0) {
    // Two documents can spell the same material name; the path keeps their
    // lists apart, while the notice still prints the bare name.
    const key = `${source.file_path}\0${source.material_name}`;
    const entry = ignored.get(key) ?? { material: source.material_name, names: new Set<string>() };
    for (const name of unrepresented) entry.names.add(name);
    ignored.set(key, entry);
  }

  // A copy: the batch prefill shares one info object across every prim bound
  // to that material. A document that maps no channel keeps the backend's
  // surface (null, so gray) instead of blanking an authored one.
  return { ...info, surface: mapping.surface ?? info.surface };
}

// The document's own folder: readDocument joins the document's image paths
// against it and mapToPreviewSurface the still-relative ones.
function documentDir(filePath: string): string {
  const separator = filePath.includes("\\") ? "\\" : "/";
  return filePath.slice(0, filePath.lastIndexOf(separator) + 1);
}
