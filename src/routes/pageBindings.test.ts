import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const page = readFileSync(fileURLToPath(new URL("./+page.svelte", import.meta.url)), "utf8");

describe("+page.svelte RenderingTab bindings", () => {
  it("binds every graphics setting prop to RenderingTab", () => {
    const props = [
      "transmissionMode",
      "transmissionQuality",
      "transmissionThickness",
      "normalMapStrength",
      "normalMapFlipGreen",
      "clearcoatScale",
      "clearcoatRoughnessScale",
      "roughnessScale",
      "metalnessScale",
      "udimMipmaps",
      "shadowBiasScale",
      "lightUnits",
    ];
    for (const prop of props) {
      expect(page).toContain(`bind:${prop}={viewerSettings.${prop}}`);
    }
  });
});

describe("handleExport cleanup", () => {
  const start = page.indexOf("async function handleExport");
  const end = page.indexOf("// The stage's composition messages", start);
  const handleExport = page.slice(start, end);
  const finallyStart = handleExport.indexOf("finally {");
  const finallyBlock = handleExport.slice(finallyStart);

  it("clears loadingProgress on every exit, including cancel", () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(finallyStart).toBeGreaterThan(-1);
    expect(finallyBlock).toContain("loadOrchestrator.loadingProgress = null");
  });
});
