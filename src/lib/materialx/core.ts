// MaterialX core bindings, vendored from the v1.39.6 release into
// static/materialx/. Vite serves static/ at / in dev and copies it into the
// build (module URLs in dev are served from static/materialx/), so the app loads offline.
//
// The emscripten glue resolves its sibling .wasm from import.meta.url, which
// is why the pair must stay together. Verified 2026-12-10 that it loads under
// vitest's default node environment: the glue falls back to node's fs, and the
// fixture test below reads a real document through it.

// Only the members this frontend uses. Discovered against the v1.39.6 build:
// inputs and outputs share the same port calls, and a nodegraph answers
// getOutput for the output an input names.
export type MtlxElement = {
  getName: () => string;
  // Graph-qualified, e.g. "NG_KingBlack/mtlximage1". Identity is per wrapper,
  // so this path is the only stable way to recognise a revisited element.
  getNamePath: () => string;
  getCategory: () => string;
  // The element's own attribute, empty when absent: MaterialX also allows a
  // colour space on an <image> element, not only on its file input.
  getColorSpace: () => string;
  // Null on the document.
  getParent: () => MtlxElement | null;
  // Matches direct children only: pass "NG_Inner" against a graph, or a slash
  // path against the document.
  getDescendant: (name: string) => MtlxElement | null;
};

export type MtlxPort = MtlxElement & {
  getType: () => string;
  getNodeName: () => string;
  getNodeGraphString: () => string;
  getOutputString: () => string;
  // Null when the named node or graph does not exist.
  getConnectedNode: () => MtlxNode | null;
  // Authored-ness: true only for an input the document spells out, so an
  // input left to the node definition answers false on all three.
  hasValue: () => boolean;
  hasNodeName: () => boolean;
  hasNodeGraphString: () => boolean;
  getValueString: () => string;
};

export type MtlxNode = MtlxElement & {
  getInputs: () => MtlxPort[];
  getInput: (name: string) => MtlxPort | null;
};

export type MtlxGraph = MtlxElement & {
  getOutput: (name: string) => MtlxPort | null;
};

export type MtlxDocument = MtlxGraph & {
  getNode: (name: string) => MtlxNode | null | undefined;
  getMaterialNodes: () => MtlxNode[];
};

export type MtlxCoreModule = {
  createDocument: () => MtlxDocument;
  // Promise-only in this build: a caller that drops the await never parses.
  readFromXmlString: (doc: MtlxDocument, text: string) => Promise<void>;
};

const CORE_URL = "/materialx/JsMaterialXCore.js";

// One module instance per URL. The map mainly keeps the fixture URL of a test
// out of the app's default cache.
const cores = new Map<string, Promise<MtlxCoreModule>>();

export function loadMtlxCore(url: string = CORE_URL): Promise<MtlxCoreModule> {
  let core = cores.get(url);
  if (!core) {
    core = import(/* @vite-ignore */ url)
      .then((mod: { default: () => Promise<MtlxCoreModule> }) => mod.default())
      // A transient fetch failure must not poison every later call.
      .catch((error: unknown) => {
        cores.delete(url);
        throw error;
      });
    cores.set(url, core);
  }
  return core;
}
