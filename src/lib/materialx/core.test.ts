// The vendored bindings are loaded from static/, served by Vite (static/ and
// dev middleware) at /materialx/. The emscripten glue resolves its sibling .wasm from
// import.meta.url, so the test hands it a file URL of the same pair.
//
// Every test passes a URL explicitly, so the default one is untested here: a
// wrong default would still pass. Task 8's GUI check covers the served path.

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

  it("does not cache a failed load", async () => {
    const missing = new URL("../../../static/materialx/NoSuchCore.js", import.meta.url).href;

    const first = loadMtlxCore(missing);
    await expect(first).rejects.toThrow();

    // A poisoned cache would hand back the settled rejection instead.
    const second = loadMtlxCore(missing);
    expect(second).not.toBe(first);
    await expect(second).rejects.toThrow();
  });

  it("loads the default url the app serves", async () => {
    const core = await loadMtlxCore();
    expect(typeof core.createDocument).toBe("function");
  });

  it("is memoized", async () => {
    const first = loadMtlxCore(CORE_URL);
    const second = loadMtlxCore(CORE_URL);

    expect(await first).toBe(await second);
  });
});
