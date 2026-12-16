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
