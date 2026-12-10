// The vendored bindings are loaded from static/, which SvelteKit serves at
// /materialx/. The emscripten glue resolves its sibling .wasm from
// import.meta.url, so the test hands it a file URL of the same pair.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadMtlxCore } from "./core";

const CORE_URL = new URL("../../../static/materialx/JsMaterialXCore.js", import.meta.url).href;
const FIXTURE = new URL("../../../src-tauri/tests/fixtures/mtlx/King_mat.mtlx", import.meta.url);

describe("loadMtlxCore", () => {
  it("parses a document from the vendored bindings", async () => {
    const core = await loadMtlxCore(CORE_URL);
    const doc = core.createDocument();
    await core.readFromXmlString(doc, readFileSync(fileURLToPath(FIXTURE), "utf8"));

    expect(doc.getNode("King_B")?.getName()).toBe("King_B");
  });

  it("is memoized", async () => {
    const first = loadMtlxCore(CORE_URL);
    const second = loadMtlxCore(CORE_URL);

    expect(await first).toBe(await second);
  });
});
