// Resolves the bindings whose `material:binding` points into a MaterialX
// document (types.ts::MtlxSource): one read and one parse per document path,
// mapped per material name onto the preview surface the renderer already
// consumes. Fail-soft: a document that cannot be read or parsed leaves the
// backend's answer (gray) in place and is warned once per file.
//
// The channel path is the default renderer. A document that draws something the
// channels cannot express also answers its generated ESSL sources, and the
// scene builder draws that instead (materialx/shaderMaterial.ts).

import type { MaterialInfo } from "../stage/types";
import { notificationStore } from "../notifications/notificationStore.svelte";
import { viewerSettings } from "../state/viewerSettings.svelte";
import { classifyDocument } from "./classify";
import { loadMtlxCore } from "./core";
import { readDocument, type MtlxMaterial } from "./document";
import {
  generateEssl,
  LIGHT_COUNT,
  loadMtlxGenShader,
  MtlxUniformError,
  type MtlxShaderBundle,
} from "./genShader";
import type { MtlxShaderSources, MtlxShaderUniforms } from "./shaderMaterial";
import { mapToPreviewSurface } from "./surfaceMapping";

export interface MtlxResolution {
  resolved: ResolvedMaterial[];
  // One entry per material that lost a node type or an input, for the notice.
  ignored: { material: string; ignored: string[] }[];
  // The documents that could not be read or parsed, by basename, for the
  // notice: without it a missing `.mtlx` is silent.
  failed: string[];
  // A generated shader was chosen but its declared uniforms could not all be
  // answered from the document: the material keeps the channel approximation,
  // and the notice says which uniform was missing.
  downgraded: { material: string; reason: string }[];
}

export type ResolvedMaterial = MaterialInfo & {
  // Present when the channel path cannot draw the material: the scene builder
  // then builds a RawShaderMaterial from these sources.
  mtlx_shader?: MtlxShaderSources;
  // The values that shader's declared uniforms expect, keyed by their
  // generated names; a texture entry is a file path.
  mtlx_uniforms?: MtlxShaderUniforms;
};

export interface MtlxResolverDeps {
  // The document text for a file path (wired to get_mtlx_document).
  fetchDocument: (filePath: string) => Promise<string>;
  // The vendored bindings are served from /materialx/ in the app; a test
  // passes a file URL of the same pair, like core.test.ts does.
  coreUrl?: string;
  // Same rule for the generator's three files.
  genUrl?: string;
}

// One read and parse per document path. The promise is cached so two materials
// of one file share both; a rejection is evicted so one transient failure does
// not poison every later load (the rule core.ts follows).
const documents = new Map<string, Promise<MtlxDocument>>();

// The text stays beside the parse: the generator parses it again.
interface MtlxDocument {
  text: string;
  materials: MtlxMaterial[];
}

function readMaterials(filePath: string, deps: MtlxResolverDeps): Promise<MtlxDocument> {
  let document = documents.get(filePath);
  if (!document) {
    const baseDir = documentDir(filePath);
    document = Promise.all([deps.fetchDocument(filePath), loadMtlxCore(deps.coreUrl)])
      .then(async ([text, core]) => ({ text, materials: await readDocument(core, text, baseDir) }))
      .catch((error: unknown) => {
        documents.delete(filePath);
        console.warn(`usdbee: cannot read MaterialX document ${filePath}:`, error);
        throw error;
      });
    documents.set(filePath, document);
  }
  return document;
}

// One generation per document content and material, kept across loads: the
// generated source depends on the document text, the material name and the light
// set the generator binds, and one generation costs ~85 ms. A scene of 15
// materials pays that once per session, not once per load.
const shaders = new Map<string, Promise<MtlxShaderBundle>>();

// Oldest first when full: an entry is two GLSL strings plus the uniform values.
const SHADER_CACHE_LIMIT = 64;

function generatedShader(
  deps: MtlxResolverDeps,
  filePath: string,
  document: MtlxDocument,
  name: string,
): Promise<MtlxShaderBundle> {
  const key = shaderKey(deps, filePath, document.text, name);
  let shader = shaders.get(key);
  if (!shader) {
    shader = loadMtlxGenShader(deps.genUrl).then((gen) =>
      generateEssl(gen, document.text, name, {
        baseDir: documentDir(filePath),
        lightCount: LIGHT_COUNT,
      }),
    );
    shader.catch(() => shaders.delete(key));
    shaders.set(key, shader);
    if (shaders.size > SHADER_CACHE_LIMIT) {
      const oldest = shaders.keys().next().value;
      if (oldest !== undefined) shaders.delete(oldest);
    }
  }
  return shader;
}

// Everything the generated source depends on. The text's identity is why a
// re-exported document generates again instead of serving the old shader: the
// load re-reads the file, so new content answers a key no entry holds.
function shaderKey(deps: MtlxResolverDeps, filePath: string, text: string, name: string): string {
  return [filePath, contentId(text), name, LIGHT_COUNT, deps.genUrl ?? "default"].join("\0");
}

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

// FNV-1a costs microseconds on a 10 KB document against the generation it
// guards. The length rides along, so two texts must also agree on size; a
// collision within that pair would serve the older source for the same path.
function contentId(text: string): string {
  let hash = FNV_OFFSET_BASIS;
  for (let index = 0; index < text.length; index++) {
    hash = Math.imul(hash ^ text.charCodeAt(index), FNV_PRIME);
  }
  return `${text.length}:${(hash >>> 0).toString(16)}`;
}

// The parse follows the load, so a document edited on disk is read again. The
// generated sources do not: their key carries the text's identity.
export function clearMtlxCache(): void {
  documents.clear();
}

export async function applyMtlxResolution(
  infos: MaterialInfo[],
  deps: MtlxResolverDeps,
): Promise<MtlxResolution> {
  const session = readSession(deps);
  // Every distinct document starts reading before the first await, so the IPC
  // calls and the parses interleave instead of costing one after the other.
  for (const info of infos) {
    const filePath = info.mtlx_source?.file_path;
    if (filePath) void session.materialsFor(filePath);
  }

  const ignored = new Map<string, { material: string; names: Set<string> }>();
  const downgraded: { material: string; reason: string }[] = [];
  const resolved: ResolvedMaterial[] = [];
  for (const info of infos) {
    resolved.push(await resolveInfo(info, session.materialsFor, ignored, downgraded, deps));
  }
  return {
    resolved,
    ignored: [...ignored.values()]
      .map((entry) => ({ material: entry.material, ignored: [...entry.names].sort() }))
      .sort((a, b) => a.material.localeCompare(b.material)),
    failed: [...session.failed].sort(),
    downgraded,
  };
}

// One binding, outside a load: the appearance popover asks about the prim under
// the pointer. Same document cache as the load, so a document the build parsed
// is not parsed again.
export async function resolveOne(info: MaterialInfo, deps: MtlxResolverDeps): Promise<ResolvedMaterial> {
  const session = readSession(deps);
  return resolveInfo(info, session.materialsFor, new Map(), [], deps);
}

interface ReadSession {
  materialsFor: (filePath: string) => Promise<MtlxDocument | null>;
  failed: Set<string>;
}

// One read per distinct document per resolution, so a single batch never reads
// the same document twice, not even after its first read failed.
function readSession(deps: MtlxResolverDeps): ReadSession {
  const failed = new Set<string>();
  const perFile = new Map<string, Promise<MtlxDocument | null>>();
  const materialsFor = (filePath: string): Promise<MtlxDocument | null> => {
    let document = perFile.get(filePath);
    if (!document) {
      document = readMaterials(filePath, deps).catch(() => {
        failed.add(basename(filePath)); // warned already
        return null;
      });
      perFile.set(filePath, document);
    }
    return document;
  };
  return { materialsFor, failed };
}

async function resolveInfo(
  info: MaterialInfo,
  materialsFor: (filePath: string) => Promise<MtlxDocument | null>,
  ignored: Map<string, { material: string; names: Set<string> }>,
  downgraded: { material: string; reason: string }[],
  deps: MtlxResolverDeps,
): Promise<ResolvedMaterial> {
  const source = info.mtlx_source;
  if (!source) return info;

  const document = await materialsFor(source.file_path);
  if (!document) return info; // unreadable document: keep the gray material
  const material = document.materials.find((candidate) => candidate.name === source.material_name);
  if (!material) {
    console.warn(`usdbee: ${source.file_path} has no material ${source.material_name}`);
    return info;
  }

  const mapping = mapToPreviewSurface(material, documentDir(source.file_path));
  // Only a material the channels actually draw may be described as
  // approximated: a generated one draws what it lost through the channels.
  const recordIgnored = () => {
    const unrepresented = new Set([...classifyDocument(material, "channels").ignored, ...mapping.ignored]);
    if (unrepresented.size === 0) return;
    // Two documents can spell the same material name; the path keeps their
    // lists apart, while the notice still prints the bare name.
    const key = `${source.file_path}\0${source.material_name}`;
    const entry = ignored.get(key) ?? { material: source.material_name, names: new Set<string>() };
    for (const name of unrepresented) entry.names.add(name);
    ignored.set(key, entry);
  };

  // A copy: the batch prefill shares one info object across every prim bound
  // to that material. The document names the material it draws (the backend
  // answered the prim's own name); a document that maps no channel keeps the
  // backend's surface (null, so gray) instead of blanking an authored one.
  const resolved: ResolvedMaterial = {
    ...info,
    name: material.name,
    surface: mapping.surface ?? info.surface,
  };
  // The user's RENDERING-tab setting is the only source of the fidelity. A
  // change rebuilds the scene (sceneIntegration::reloadMaterialsForFidelity),
  // so this read answers the mode in force at the moment of the resolution.
  if (!classifyDocument(material, viewerSettings.materialFidelity).useGenerated) {
    recordIgnored();
    return resolved;
  }

  try {
    const shader = await generatedShader(deps, source.file_path, document, material.name);
    return {
      ...resolved,
      mtlx_shader: { vertex: shader.vertex, fragment: shader.fragment },
      mtlx_uniforms: shader.uniforms,
    };
  } catch (error) {
    // Fail-soft: a document the generator cannot draw keeps the channel
    // approximation instead of failing the load.
    recordIgnored();
    if (error instanceof MtlxUniformError) {
      downgraded.push({ material: material.name, reason: error.message });
    } else {
      // No declared uniform explains this one (a numeric abort inside the
      // generator, an unloaded glue): without a notice the approximation line
      // reads as the document's own limit. The group coalesces the materials
      // of one broken document into a single toast.
      notificationStore.push({
        kind: "warning",
        text: "MaterialX shader generation failed: the material keeps the channel approximation",
        group: "mtlx:shader:failed",
      });
    }
    console.warn(`usdbee: cannot generate a shader for ${material.name}:`, error);
    return resolved;
  }
}

function basename(filePath: string): string {
  const separator = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return filePath.slice(separator + 1);
}

// The document's own folder: readDocument joins the document's image paths
// against it and mapToPreviewSurface the still-relative ones.
function documentDir(filePath: string): string {
  const separator = filePath.includes("\\") ? "\\" : "/";
  return filePath.slice(0, filePath.lastIndexOf(separator) + 1);
}
