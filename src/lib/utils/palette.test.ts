// Pure palette helpers: splitting a typed path prefix into the directory the
// backend lists plus the seed the client filters by, and the result panel's
// payload rendering.

import { describe, expect, it } from "vitest";
import {
  dirKey,
  filterDirEntries,
  filterPrimPaths,
  pngBase64,
  resultText,
  splitPrefix,
  stepSuggestion,
} from "./palette";

const entries = [
  { name: "Code", is_dir: true },
  { name: "cover.png", is_dir: false },
  { name: "bike.usd", is_dir: false },
  { name: "couch.usda", is_dir: false },
];

describe("splitPrefix", () => {
  it("splits a partially typed last component", () => {
    expect(splitPrefix("~/Code/us")).toEqual({ parent: "~/Code", seed: "us" });
    expect(splitPrefix("/usr/loc")).toEqual({ parent: "/usr", seed: "loc" });
  });

  it("lists a directory with no seed when the path ends in a separator", () => {
    expect(splitPrefix("~/Code/")).toEqual({ parent: "~/Code/", seed: "" });
    expect(splitPrefix("/")).toEqual({ parent: "/", seed: "" });
    expect(splitPrefix("~/")).toEqual({ parent: "~/", seed: "" });
  });

  it("treats home as a directory, not a seed", () => {
    expect(splitPrefix("~")).toEqual({ parent: "~", seed: "" });
    expect(splitPrefix("")).toEqual({ parent: "", seed: "" });
  });
});

describe("dirKey", () => {
  it("gives one spelling per directory", () => {
    expect(dirKey("~/mod")).toBe("~/");
    expect(dirKey("~/")).toBe("~/");
    expect(dirKey("~")).toBe("~/");
    expect(dirKey("/usr/loc")).toBe("/usr/");
    expect(dirKey("/usr/")).toBe("/usr/");
  });

  it("keeps the relative and empty roots apart", () => {
    expect(dirKey("")).toBe("");
    expect(dirKey("rel/x")).toBe("rel/");
    expect(dirKey("/")).toBe("/");
  });
});

describe("filterDirEntries", () => {
  it("keeps only entries whose name contains the typed seed", () => {
    expect(filterDirEntries("~/Code/us", entries)).toEqual([
      { value: "~/Code/bike.usd", is_dir: false },
      { value: "~/Code/couch.usda", is_dir: false },
    ]);
  });

  it("builds full paths for every entry when there is no seed", () => {
    expect(filterDirEntries("~/Code/", entries).map((s) => s.value)).toEqual([
      "~/Code/Code/",
      "~/Code/cover.png",
      "~/Code/bike.usd",
      "~/Code/couch.usda",
    ]);
  });

  it("joins from home and from the filesystem root", () => {
    expect(filterDirEntries("~", [{ name: "Code", is_dir: true }])).toEqual([
      { value: "~/Code/", is_dir: true },
    ]);
    expect(filterDirEntries("/", [{ name: "usr", is_dir: true }])).toEqual([
      { value: "/usr/", is_dir: true },
    ]);
  });

  it("accepts a directory from the seeded home prefix", () => {
    expect(filterDirEntries("~/", entries)).toEqual([
      { value: "~/Code/", is_dir: true },
      { value: "~/cover.png", is_dir: false },
      { value: "~/bike.usd", is_dir: false },
      { value: "~/couch.usda", is_dir: false },
    ]);
  });

  it("matches the seed case-insensitively", () => {
    expect(filterDirEntries("~/Code/CO", entries).map((s) => s.value)).toEqual([
      "~/Code/Code/",
      "~/Code/cover.png",
      "~/Code/couch.usda",
    ]);
  });
});

describe("filterPrimPaths", () => {
  const paths = ["/World", "/World/Bike", "/World/Bike/Wheel", "/Environment"];

  it("keeps prim paths containing the typed text", () => {
    expect(filterPrimPaths("wheel", paths).map((s) => s.value)).toEqual(["/World/Bike/Wheel"]);
  });

  it("lists every path for an empty query", () => {
    expect(filterPrimPaths("", paths)).toHaveLength(paths.length);
  });

  it("caps the rows it returns", () => {
    const many = Array.from({ length: 500 }, (_, i) => `/Prim${i}`);
    expect(filterPrimPaths("", many).length).toBeLessThanOrEqual(100);
  });
});

describe("stepSuggestion", () => {
  it("moves down and up, wrapping at both ends", () => {
    expect(stepSuggestion(0, 1, 3)).toBe(1);
    expect(stepSuggestion(2, 1, 3)).toBe(0);
    expect(stepSuggestion(0, -1, 3)).toBe(2);
    expect(stepSuggestion(1, -1, 3)).toBe(0);
  });

  it("stays at the first row when the list is empty", () => {
    expect(stepSuggestion(0, 1, 0)).toBe(0);
    expect(stepSuggestion(0, -1, 0)).toBe(0);
  });
});

describe("result panel", () => {
  it("reads the base64 out of a screenshot payload", () => {
    expect(pngBase64({ png_base64: "AAAA" })).toBe("AAAA");
    expect(pngBase64({ png_base64: 4 })).toBeNull();
    expect(pngBase64({ stage_loaded: true })).toBeNull();
    expect(pngBase64("plain")).toBeNull();
    expect(pngBase64(null)).toBeNull();
  });

  it("pretty-prints a JSON payload and shows errors verbatim", () => {
    expect(resultText({ ok: true, payload: { a: 1 } })).toBe('{\n  "a": 1\n}');
    expect(resultText({ ok: false, payload: "no viewport available" })).toBe("no viewport available");
    expect(resultText({ ok: true, payload: undefined })).toBe("null");
  });
});

describe("Windows paths", () => {
  it("splits Windows backslash paths like POSIX paths", () => {
    expect(splitPrefix("C:\\Users\\me\\doc")).toEqual({ parent: "C:\\Users\\me", seed: "doc" });
    expect(splitPrefix("C:\\Users\\me\\")).toEqual({ parent: "C:\\Users\\me\\", seed: "" });
    expect(splitPrefix("C:\\")).toEqual({ parent: "C:\\", seed: "" });
    expect(splitPrefix("doc")).toEqual({ parent: "", seed: "doc" });
  });

  it("keys Windows directories consistently and distinctly", () => {
    expect(dirKey("C:\\Users\\me\\doc")).toBe(dirKey("C:\\Users\\me\\"));
    expect(dirKey("C:\\Users\\me\\doc")).toBe("C:\\Users\\me\\");
    expect(dirKey("C:\\Users\\other\\doc")).not.toBe(dirKey("C:\\Users\\me\\doc"));
    expect(dirKey("C:\\Users\\other\\doc")).not.toBe("");
  });

  it("builds full Windows paths for directory suggestions instead of bare names", () => {
    expect(
      filterDirEntries("C:\\Users\\me\\doc", [
        { name: "mydoc.usda", is_dir: false },
        { name: "mydocDir", is_dir: true },
        { name: "unrelated.usd", is_dir: false },
      ]),
    ).toEqual([
      { value: "C:\\Users\\me\\mydoc.usda", is_dir: false },
      { value: "C:\\Users\\me\\mydocDir\\", is_dir: true },
    ]);
  });
});

describe("UNC paths", () => {
  it("lists a UNC share root as a directory with no seed", () => {
    const prefix = "\\\\server\\share";
    expect(splitPrefix(prefix)).toEqual({ parent: prefix, seed: "" });
    expect(dirKey(prefix)).toBe("\\\\server\\share\\");
    expect(filterDirEntries(prefix, [{ name: "docs", is_dir: true }])).toEqual([
      { value: "\\\\server\\share\\docs\\", is_dir: true },
    ]);
  });

  it("lists a bare UNC server root as a directory with no seed", () => {
    const prefix = "\\\\server";
    expect(splitPrefix(prefix)).toEqual({ parent: "\\\\server\\", seed: "" });
    expect(dirKey(prefix)).toBe("\\\\server\\");
  });

  it("keys trailing and non-trailing share roots to the same directory", () => {
    expect(dirKey("\\\\server\\share\\")).toBe("\\\\server\\share\\");
    expect(dirKey("\\\\server\\share\\")).toBe(dirKey("\\\\server\\share"));
  });
});
