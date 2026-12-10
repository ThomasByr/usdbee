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
