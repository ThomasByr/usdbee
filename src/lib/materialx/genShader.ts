// MaterialX shader generator bindings, vendored from the v1.39.6 release into
// static/materialx/ next to the core pair. Unlike the core, this build needs a
// third file: JsMaterialXGenShader.data holds the standard libraries (node
// definitions and GLSL snippets), so generation is offline.
//
// The loader mirrors core.ts: one module instance per URL, a rejected load
// evicted, and a narrow typed surface. The difference is what the promise
// resolves to: the standard libraries cost ~138 ms, so the promise resolves a
// generator and context that already have them loaded, and every generation
// reuses them.

// Names discovered by inspecting the v1.39.6 build at runtime. Only what is
// called here: the module exposes ~205 bindings.
import { joinPath } from "./document";
import type { MtlxShaderSources, MtlxShaderUniforms } from "./shaderMaterial";

export type MtlxGenElement = {
  getName: () => string;
  getNamePath: () => string;
  // Copies the standard libraries into this document. Required: generation
  // looks node definitions up in the document it is given.
  importLibrary: (libraries: MtlxGenDocument) => void;
  // Releases the C++ side. Leaving this out grows the wasm heap per call.
  delete: () => void;
};

export type MtlxGenDocument = MtlxGenElement & {
  getMaterialNodes: () => MtlxGenElement[];
  getNodeDef: (name: string) => MtlxGenElement | null;
};

export type MtlxGenContext = {
  getOptions: () => {
    // Set after the standard libraries load: that call resets it to 1.
    hwMaxActiveLightSources: number;
  };
};

export type MtlxGenGenerator = {
  generate: (name: string, element: MtlxGenElement, context: MtlxGenContext) => MtlxShader;
};

// The generated stage publishes one port per uniform it declares. Its value is
// the authored value, else the nodedef default the generator applied — the
// source `getUniformValues` reads upstream.
export type MtlxTypedValue = { getValueString: () => string };
export type MtlxShaderPort = { getValue: () => MtlxTypedValue | null };
export type MtlxUniformBlock = { get: (name: string) => MtlxShaderPort | null };
export type MtlxShaderStage = { getUniformBlocks: () => Record<string, MtlxUniformBlock> };

export type MtlxShader = {
  // "vertex" and "pixel" are MaterialX's stage names; the pixel stage is the
  // fragment shader.
  getSourceCode: (stage: "vertex" | "pixel") => string;
  getStage: (stage: "vertex" | "pixel", index?: number) => MtlxShaderStage;
  delete: () => void;
};

export interface MtlxGenModule {
  createDocument: () => MtlxGenDocument;
  // Promise-only in this build: a caller that drops the await never parses.
  readFromXmlString: (doc: MtlxGenDocument, text: string) => Promise<void>;
  // Node definitions live in the standard libraries, not in a parsed document.
  getShaderNodes: (node: MtlxGenElement, type: string) => MtlxGenElement[];
  surfaceShaderType: string;
  standardLibraries: MtlxGenDocument;
  generator: MtlxGenGenerator;
  context: MtlxGenContext;
  // Binds a light shader to a light type id (HwShaderGenerator's static): the
  // generated LightData struct and sampleLightSource follow the bound set.
  bindLightShader: (nodeDef: MtlxGenElement, lightTypeId: number) => void;
  unbindLightShaders: () => void;
}

type MtlxGenBindings = {
  createDocument: () => MtlxGenDocument;
  readFromXmlString: (doc: MtlxGenDocument, text: string) => Promise<void>;
  getShaderNodes: (node: MtlxGenElement, type: string) => MtlxGenElement[];
  getSurfaceShaderTypeString: () => string;
  loadStandardLibraries: (context: MtlxGenContext) => MtlxGenDocument | null;
  EsslShaderGenerator: { create: () => MtlxGenGenerator };
  GenContext: new (generator: MtlxGenGenerator) => MtlxGenContext;
  HwShaderGenerator: {
    bindLightShader: (nodeDef: MtlxGenElement, lightTypeId: number, context: MtlxGenContext) => void;
    unbindLightShaders: (context: MtlxGenContext) => void;
  };
};

const GEN_URL = "/materialx/JsMaterialXGenShader.js";
const VERSION_LINE = /^#version[^\n]*\n/;
const WASM_FILE = "JsMaterialXGenShader.wasm";
const DATA_FILE = "JsMaterialXGenShader.data";

// One instance per URL, as in core.ts: a fixture URL in a test must not leak
// into the app's default cache.
const generators = new Map<string, Promise<MtlxGenModule>>();

export function loadMtlxGenShader(url: string = GEN_URL): Promise<MtlxGenModule> {
  let generator = generators.get(url);
  if (!generator) {
    generator = create(url).catch((error: unknown) => {
      generators.delete(url);
      throw error;
    });
    generators.set(url, generator);
  }
  return generator;
}

// The glue resolves the .wasm and the .data through locateFile, falling back
// to a bare filename for the .data, which node reads relative to the working
// directory. Resolving against the glue's own URL keeps the three files
// together; node reads a path, a webview fetches an http URL.
async function create(url: string): Promise<MtlxGenModule> {
  const directory = url.slice(0, url.lastIndexOf("/") + 1);
  const locateFile = (name: string) => (directory + name).replace(/^file:\/\//, "");

  const assets = await generatorAssets(directory);
  const mod = (await import(/* @vite-ignore */ url)) as {
    default: (options: {
      locateFile: (name: string) => string;
      wasmBinary?: ArrayBuffer;
      getPreloadedPackage?: (name: string, size: number) => ArrayBuffer;
    }) => Promise<MtlxGenBindings>;
  };
  const mx = await mod.default({ locateFile, ...assets });

  const generator = mx.EsslShaderGenerator.create();
  const context = new mx.GenContext(generator);
  const standardLibraries = mx.loadStandardLibraries(context);
  if (!standardLibraries) {
    throw new Error(`No MaterialX standard libraries in ${directory}`);
  }

  return {
    createDocument: mx.createDocument,
    readFromXmlString: mx.readFromXmlString,
    getShaderNodes: mx.getShaderNodes,
    surfaceShaderType: mx.getSurfaceShaderTypeString(),
    standardLibraries,
    generator,
    context,
    bindLightShader: (nodeDef, lightTypeId) =>
      mx.HwShaderGenerator.bindLightShader(nodeDef, lightTypeId, context),
    unbindLightShaders: () => mx.HwShaderGenerator.unbindLightShaders(context),
  };
}

// A document the generator can draw but whose declared uniforms it cannot
// answer: the resolver then keeps the channel material instead of escalating
// to a shader that would sample nothing.
export class MtlxUniformError extends Error {}

// Emscripten's abort rejects a promise it never hands back, so a file the glue
// cannot read escapes as an unhandled rejection instead of a failure a caller
// handles. Reading the pair here keeps that failure ours: one request each, the
// same bytes. A file URL is node reading the vendored pair (the tests), which
// fetch cannot do: those keep the glue's own loading.
interface MtlxGenAssets {
  wasmBinary?: ArrayBuffer;
  getPreloadedPackage?: () => ArrayBuffer;
}

async function generatorAssets(directory: string): Promise<MtlxGenAssets> {
  const wasmUrl = directory + WASM_FILE;
  if (wasmUrl.startsWith("file:")) return {};
  const [wasmBinary, data] = await Promise.all([readBinary(wasmUrl), readBinary(directory + DATA_FILE)]);
  return { wasmBinary, getPreloadedPackage: () => data };
}

async function readBinary(url: string): Promise<ArrayBuffer> {
  const failure = (reason: string) => new Error(`No MaterialX generator asset at ${url}: ${reason}`);
  let response: Response;
  try {
    response = await fetch(url);
  } catch (error) {
    throw failure(String(error));
  }
  if (!response.ok) throw failure(`${response.status} ${response.statusText}`);
  return response.arrayBuffer();
}

export interface MtlxShaderBundle extends MtlxShaderSources {
  // One value per uniform the pixel stage publishes, keyed by its generated
  // name. Texture uniforms hold the image path, joined against `baseDir`.
  uniforms: MtlxShaderUniforms;
}

// The generated LightData struct and sampleLightSource are empty until a light
// shader is bound (HwShaderGenerator::bindLightShader). Type id 1 is the one
// directional sampler the rig maps onto (render/lightUniforms.ts).
export const DIRECTIONAL_LIGHT_TYPE_ID = 1;
const DIRECTIONAL_LIGHT_DEF = "ND_directional_light";

// The rig carries one directional light, so the generated light array is one
// entry wide. Part of what the generated source depends on.
export const LIGHT_COUNT = 1;

// Answers GLSL ES 3.0 for one material. three.js manages the #version
// directive itself (glslVersion: GLSL3), so both sources drop it the way the
// reference viewer does.
//
// An unknown material rejects with an Error naming it.
export async function generateEssl(
  gen: MtlxGenModule,
  text: string,
  materialName: string,
  opts: { lightCount?: number; baseDir?: string } = {},
): Promise<MtlxShaderBundle> {
  const doc = gen.createDocument();
  try {
    doc.importLibrary(gen.standardLibraries);
    await gen.readFromXmlString(doc, text);

    const material = doc.getMaterialNodes().find((node) => node.getName() === materialName);
    if (!material) {
      throw new Error(`No material named "${materialName}" in the document`);
    }
    const shaderNode = gen.getShaderNodes(material, gen.surfaceShaderType)[0];
    if (!shaderNode) {
      throw new Error(`Material "${materialName}" has no surface shader`);
    }

    gen.context.getOptions().hwMaxActiveLightSources = opts.lightCount ?? LIGHT_COUNT;
    const lightDef = doc.getNodeDef(DIRECTIONAL_LIGHT_DEF);
    if (!lightDef) {
      throw new Error(`The standard libraries define no ${DIRECTIONAL_LIGHT_DEF}`);
    }
    // Bound and unbound around a synchronous generate: the context is shared by
    // every material, and a leak would add the light functions to the next one.
    gen.bindLightShader(lightDef, DIRECTIONAL_LIGHT_TYPE_ID);
    try {
      const shader = gen.generator.generate(shaderNode.getNamePath(), shaderNode, gen.context);
      try {
        const vertex = shader.getSourceCode("vertex").replace(VERSION_LINE, "");
        const fragment = shader.getSourceCode("pixel").replace(VERSION_LINE, "");
        // Generation never returns empty sources today. A silent "" would hand
        // three.js a shader that links to nothing and fails far from here.
        if (!vertex || !fragment) {
          throw new Error(`Generated empty shader sources for material "${materialName}"`);
        }
        const uniforms = uniformValues(shader, materialName, opts.baseDir ?? "");
        return { vertex, fragment, uniforms };
      } finally {
        shader.delete();
      }
    } finally {
      gen.unbindLightShaders();
    }
  } finally {
    doc.delete();
  }
}

const PUBLIC_BLOCK = "// Uniform block: PublicUniforms";
const DECLARATION = /^uniform\s+(\w+)\s+(\w+);$/gm;
const SAMPLER = "sampler2D";

// The declared type drives the parse: the port answers a stringified value
// ("1, 1", "false", a file path), the declaration says what shape to hand
// three.js. A sampler answers its image path.
function uniformValues(shader: MtlxShader, materialName: string, baseDir: string): MtlxShaderUniforms {
  const props = shader.getStage("pixel", 0).getUniformBlocks().PublicUniforms;
  const uniforms: MtlxShaderUniforms = {};
  for (const [type, name] of declarations(publicBlock(shader.getSourceCode("pixel")))) {
    const value = props.get(name)?.getValue()?.getValueString() ?? null;
    if (type === SAMPLER && !value) {
      throw new MtlxUniformError(`${materialName} declares no image for ${name}`);
    }
    uniforms[name] = type === SAMPLER ? joinPath(baseDir, value ?? "") : coerce(type, value);
  }
  return uniforms;
}

// The generator writes the public block last, before the stage inputs; a blank
// line closes it. Both markers are its own template, not this file's invention.
function publicBlock(fragment: string): string {
  const start = fragment.indexOf(PUBLIC_BLOCK);
  if (start < 0) return "";
  const body = fragment.slice(start + PUBLIC_BLOCK.length);
  const end = body.search(/\n\s*\n/);
  return end < 0 ? body : body.slice(0, end);
}

function declarations(block: string): [string, string][] {
  return [...block.matchAll(DECLARATION)].map((match) => [match[1] ?? "", match[2] ?? ""]);
}

const VECTOR_SIZES: Record<string, number> = { vec2: 2, vec3: 3, vec4: 4, mat4: 16 };

// MaterialX's boolean is a GLSL bool; three uploads an int for it.
function coerce(type: string, raw: string | null): number | number[] | string {
  if (type === "bool") return raw === "true" ? 1 : 0;
  const numbers = (raw ?? "")
    .split(/[,\s]+/)
    .filter((token) => token !== "")
    .map(Number)
    .filter((value) => Number.isFinite(value));
  if (type === "float" || type === "int") return numbers[0] ?? 0;
  const size = VECTOR_SIZES[type];
  if (size === undefined) return raw ?? "";
  return Array.from({ length: size }, (_, index) => numbers[index] ?? 0);
}
