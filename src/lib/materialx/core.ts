// MaterialX core bindings, vendored from the v1.39.6 release into
// static/materialx/. SvelteKit serves that folder at /materialx/ in dev and
// copies it into the build, so the app loads offline.
//
// The emscripten glue resolves its sibling .wasm from import.meta.url, which
// is why the pair must stay together. Verified 2026-12-10 that it loads under
// vitest's default node environment: the glue falls back to node's fs, and the
// fixture test below reads a real document through it.

// Only the members this frontend uses. Task 5 adds the traversal calls.
export type MtlxNode = {
  getName: () => string;
};

export type MtlxDocument = {
  getNode: (name: string) => MtlxNode | null | undefined;
};

export type MtlxCoreModule = {
  createDocument: () => MtlxDocument;
  // The build returns a promise; awaiting a plain return stays correct.
  readFromXmlString: (doc: MtlxDocument, text: string) => Promise<void> | void;
};

const CORE_URL = "/materialx/JsMaterialXCore.js";

// One module instance per URL: instantiating the wasm again would leak a
// second heap for no gain.
const cores = new Map<string, Promise<MtlxCoreModule>>();

export function loadMtlxCore(url: string = CORE_URL): Promise<MtlxCoreModule> {
  let core = cores.get(url);
  if (!core) {
    core = import(/* @vite-ignore */ url).then((mod: { default: () => Promise<MtlxCoreModule> }) =>
      mod.default(),
    );
    cores.set(url, core);
  }
  return core;
}
