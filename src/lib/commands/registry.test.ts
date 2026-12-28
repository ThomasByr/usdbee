import { describe, expect, it } from "vitest";
import { COMMANDS, commandTitle } from "./registry.mjs";

const ALLOWED_TYPES = ["string", "number", "vec3"];
const AUTOCOMPLETE_KINDS = ["file_path", "prim_path"];

describe("command registry", () => {
  it("names every command once, in snake_case", () => {
    const names = COMMANDS.map((command) => command.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^[a-z]+(_[a-z]+)*$/);
  });

  it("describes every command", () => {
    for (const command of COMMANDS) {
      expect(command.description.trim()).not.toBe("");
    }
  });

  it("declares args with known types and hints", () => {
    for (const command of COMMANDS) {
      for (const arg of command.args) {
        expect(ALLOWED_TYPES).toContain(arg.type);
        expect(typeof arg.key).toBe("string");
        if (arg.optional !== undefined) expect(arg.optional).toBe(true);
        if (arg.describe !== undefined) expect(typeof arg.describe).toBe("string");
        if (arg.autocomplete !== undefined) {
          // Autocomplete is a text affordance: a list of paths fills a string.
          expect(arg.type).toBe("string");
          expect(AUTOCOMPLETE_KINDS).toContain(arg.autocomplete);
        }
      }
    }
  });

  it("exposes the 22 bridge commands the MCP server registers", () => {
    const bridge = COMMANDS.filter((command) => command.mcp !== false);
    expect(bridge.map((command) => command.name)).toEqual([
      "status",
      "load_scene",
      "unload_scene",
      "inspect_scene",
      "search_objects",
      "select_node",
      "transform_object",
      "open_variants",
      "list_variants",
      "set_variant",
      "play",
      "pause",
      "set_time",
      "step_frame",
      "get_performance",
      "box_report",
      "reset_performance",
      "set_camera",
      "look_through_camera",
      "screenshot",
      "close_app",
      "release_camera",
    ]);
  });

  it("carries the palette-only frame stepping commands", () => {
    for (const name of ["next_frame", "previous_frame"]) {
      expect(COMMANDS).toContainEqual(expect.objectContaining({ name, mcp: false, args: [] }));
    }
  });
});

describe("commandTitle", () => {
  it("turns a snake_case name into a sentence-case title", () => {
    expect(commandTitle("load_scene")).toBe("Load scene");
    expect(commandTitle("status")).toBe("Status");
    expect(commandTitle("swap_tab_left")).toBe("Swap tab left");
  });
});
