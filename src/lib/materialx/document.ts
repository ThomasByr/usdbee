// Reads a MaterialX document's text into the small typed model the mapper
// consumes. Traversal uses the core bindings' own element API: an input names
// its producer with either `nodename` or a `nodegraph` + `output` pair, and a
// graph output can name another graph in turn.

import type { MtlxCoreModule, MtlxGraph, MtlxNode, MtlxPort } from "./core";

export interface MtlxImageInput {
  name: string;
  file_path: string;
  color_space: "sRGB" | "raw";
}

export interface MtlxNormalInput {
  name: string;
  file_path: string;
}

export interface MtlxMaterial {
  name: string;
  surfaceType: "standard_surface" | "open_pbr_surface";
  constants: Map<string, { value: number[]; type: string }>;
  images: MtlxImageInput[];
  normalMaps: MtlxNormalInput[];
  // Every surface input the document spells out, sorted. The image list keys by
  // element, so several inputs can share one entry; this field is the
  // input-level truth the mapper reports the unrepresentable ones from.
  authoredInputs: string[];
  nodeTypes: string[];
  unresolved: string[];
}

// Degenerate documents (a cycle written without nodename) must still answer.
const MAX_MTLX_DEPTH = 32;

const SURFACE_TYPES = ["standard_surface", "open_pbr_surface"];
const IMAGE_NODES = ["image", "tiledimage"];
const NORMAL_NODE = "normalmap";
const SRGB_TEXTURE = "srgb_texture";

export async function readDocument(
  core: MtlxCoreModule,
  text: string,
  baseDir: string,
): Promise<MtlxMaterial[]> {
  const document = core.createDocument();
  await core.readFromXmlString(document, text);

  const materials: MtlxMaterial[] = [];
  for (const material of document.getMaterialNodes()) {
    if (material.getCategory() !== "surfacematerial") continue;
    const surface = material.getInput("surfaceshader")?.getConnectedNode();
    if (!surface) continue;
    const surfaceType = surface.getCategory();
    // Every other surface element is reported to the caller as "no material".
    if (!isSurfaceType(surfaceType)) continue;
    materials.push(readMaterial(material, surface, surfaceType, baseDir));
  }
  return materials;
}

function isSurfaceType(category: string): category is MtlxMaterial["surfaceType"] {
  return SURFACE_TYPES.includes(category);
}

function readMaterial(
  material: MtlxNode,
  surface: MtlxNode,
  surfaceType: MtlxMaterial["surfaceType"],
  baseDir: string,
): MtlxMaterial {
  const nodeTypes = new Set<string>([surfaceType]);
  // Keyed by element path: several surface inputs often reach the same image,
  // and the first input to reach it names the entry.
  const images = new Map<string, MtlxImageInput>();
  const normalMaps = new Map<string, MtlxNormalInput>();
  const constants = new Map<string, { value: number[]; type: string }>();
  const authoredInputs = new Set<string>();
  const unresolved: string[] = [];

  for (const input of surface.getInputs()) {
    const name = input.getName();
    if (input.hasValue() || input.hasNodeName() || input.hasNodeGraphString()) {
      authoredInputs.add(name);
    }
    if (input.hasValue() && input.getValueString() !== "") {
      constants.set(name, { value: parseValue(input.getValueString()), type: input.getType() });
    }
    const walk = walkProducer(input, name, baseDir, { nodeTypes, images, normalMaps });
    if (!walk) unresolved.push(name);
  }

  return {
    name: material.getName(),
    surfaceType,
    constants,
    images: [...images.values()],
    normalMaps: [...normalMaps.values()],
    authoredInputs: [...authoredInputs].sort(),
    nodeTypes: [...nodeTypes].sort(),
    unresolved,
  };
}

type Collected = {
  nodeTypes: Set<string>;
  images: Map<string, MtlxImageInput>;
  normalMaps: Map<string, MtlxNormalInput>;
};

// Answers false when the producer chain could not be followed to its end.
function walkProducer(port: MtlxPort, inputName: string, baseDir: string, collected: Collected): boolean {
  return visitPort(port, inputName, baseDir, collected, new Set<string>(), false, 0);
}

function visitPort(
  port: MtlxPort,
  inputName: string,
  baseDir: string,
  collected: Collected,
  ancestors: Set<string>,
  isNormal: boolean,
  depth: number,
): boolean {
  // A literal port has no producer; that is a complete walk, not a failure.
  // Checked before the budget so a literal at the last level is not a false
  // failure, and because a literal cannot recurse.
  if (!port.getNodeGraphString() && !port.getNodeName()) return true;
  if (depth > MAX_MTLX_DEPTH) return false;

  const node = resolvePort(port);
  if (!node) return false;

  const path = node.getNamePath();
  if (ancestors.has(path)) return false;
  ancestors.add(path);
  collected.nodeTypes.add(node.getCategory());

  if (IMAGE_NODES.includes(node.getCategory())) {
    recordImage(node, path, inputName, baseDir, isNormal, collected);
  }

  const normal = isNormal || node.getCategory() === NORMAL_NODE;
  let complete = true;
  for (const input of node.getInputs()) {
    const ok = visitPort(input, inputName, baseDir, collected, ancestors, normal, depth + 1);
    if (!ok) complete = false;
  }

  ancestors.delete(path);
  return complete;
}

// Follows `nodename`, and `nodegraph` + `output` pairs including a graph output
// that names another graph. Null when a named node, graph or output is absent.
function resolvePort(port: MtlxPort): MtlxNode | null {
  let current: MtlxPort | null = port;
  for (let hop = 0; current && hop <= MAX_MTLX_DEPTH; hop++) {
    const graphName = current.getNodeGraphString();
    if (!graphName) return current.getConnectedNode() ?? null;
    current = findGraph(current, graphName)?.getOutput(current.getOutputString()) ?? null;
  }
  return null;
}

// A graph name is relative to the scope that names it, and a nodegraph may sit
// inside another nodegraph. getDescendant only searches direct children, so
// climb the parents until one holds the graph.
function findGraph(port: MtlxPort, name: string): MtlxGraph | null {
  for (let scope = port.getParent(); scope; scope = scope.getParent()) {
    const element = scope.getDescendant(name);
    if (element && element.getCategory() === "nodegraph") return element as MtlxGraph;
  }
  return null;
}

function recordImage(
  node: MtlxNode,
  path: string,
  inputName: string,
  baseDir: string,
  isNormal: boolean,
  collected: Collected,
): void {
  const file = node.getInput("file");
  const filePath = file?.getValueString() ?? "";
  if (!filePath) return;

  const file_path = joinPath(baseDir, filePath);
  if (isNormal) {
    if (!collected.normalMaps.has(path)) collected.normalMaps.set(path, { name: inputName, file_path });
    return;
  }
  if (!collected.images.has(path)) {
    collected.images.set(path, { name: inputName, file_path, color_space: imageColorSpace(node, file) });
  }
}

// An authored colour space on the file input wins; the element attribute is the
// second spelling MaterialX allows. Anything else stays raw for the mapper.
function imageColorSpace(node: MtlxNode, file: MtlxPort | null): MtlxImageInput["color_space"] {
  const colorSpace = file?.getColorSpace() || node.getColorSpace();
  return colorSpace === SRGB_TEXTURE ? "sRGB" : "raw";
}

// path.join equivalent for Windows and POSIX spellings; there is no fs here.
// Exported for the generated-shader path, which gets the same document-relative
// image paths from the generator.
export function joinPath(baseDir: string, filePath: string): string {
  const separator = baseDir.includes("\\") ? "\\" : "/";
  const base = baseDir.replace(/[\\/]+$/, "");
  const file = filePath.replace(/^[\\/]+/, "").replace(/[\\/]+/g, separator);
  if (!baseDir) return file;
  return `${base}${separator}${file}`;
}

function parseValue(text: string): number[] {
  return text
    .split(/[,\s]+/)
    .filter((token) => token !== "")
    .map(Number)
    .filter((value) => Number.isFinite(value));
}
