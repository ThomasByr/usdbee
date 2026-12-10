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

export type MtlxShader = {
  // "vertex" and "pixel" are MaterialX's stage names; the pixel stage is the
  // fragment shader.
  getSourceCode: (stage: "vertex" | "pixel") => string;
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
}

type MtlxGenBindings = {
  createDocument: () => MtlxGenDocument;
  readFromXmlString: (doc: MtlxGenDocument, text: string) => Promise<void>;
  getShaderNodes: (node: MtlxGenElement, type: string) => MtlxGenElement[];
  getSurfaceShaderTypeString: () => string;
  loadStandardLibraries: (context: MtlxGenContext) => MtlxGenDocument | null;
  EsslShaderGenerator: { create: () => MtlxGenGenerator };
  GenContext: new (generator: MtlxGenGenerator) => MtlxGenContext;
};

const GEN_URL = "/materialx/JsMaterialXGenShader.js";
const VERSION_LINE = /^#version[^\n]*\n/;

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

  const mod = (await import(/* @vite-ignore */ url)) as {
    default: (options: { locateFile: (name: string) => string }) => Promise<MtlxGenBindings>;
  };
  const mx = await mod.default({ locateFile });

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
  };
}

// Answers GLSL ES 3.0 for one material. three.js manages the #version
// directive itself (glslVersion: GLSL3), so both sources drop it the way the
// reference viewer does.
//
// An unknown material rejects with an Error naming it.
export async function generateEssl(
  gen: MtlxGenModule,
  text: string,
  materialName: string,
  opts: { lightCount?: number } = {},
): Promise<{ vertex: string; fragment: string }> {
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

    gen.context.getOptions().hwMaxActiveLightSources = opts.lightCount ?? 1;
    const shader = gen.generator.generate(shaderNode.getNamePath(), shaderNode, gen.context);
    try {
      const vertex = shader.getSourceCode("vertex").replace(VERSION_LINE, "");
      const fragment = shader.getSourceCode("pixel").replace(VERSION_LINE, "");
      // Generation never returns empty sources today. A silent "" would hand
      // three.js a shader that links to nothing and fails far from here.
      if (!vertex || !fragment) {
        throw new Error(`Generated empty shader sources for material "${materialName}"`);
      }
      return { vertex, fragment };
    } finally {
      shader.delete();
    }
  } finally {
    doc.delete();
  }
}
