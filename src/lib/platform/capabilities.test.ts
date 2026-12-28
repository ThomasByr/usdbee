// The shell capability list is the window's ACL: a missing permission fails
// silently at runtime, so the closed-window flow is pinned here on the JSON.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const config = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../../src-tauri/capabilities/default.json", import.meta.url)),
    "utf8",
  ),
) as { permissions: string[] };

describe("main window capabilities", () => {
  it("allows the palette close command to request the window close", () => {
    expect(config.permissions).toContain("core:window:allow-close");
  });

  it("keeps the base window permissions", () => {
    expect(config.permissions).toContain("core:default");
    expect(config.permissions).toContain("core:window:allow-destroy");
    expect(config.permissions).toContain("core:window:allow-show");
  });
});
