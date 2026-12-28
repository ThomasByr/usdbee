import { describe, expect, it, vi } from "vitest";
import { createPaletteSuggestions, type DirEntry } from "#lib/commands/paletteSuggestions.js";
import type { Suggestion } from "#lib/utils/palette.js";

const entries: DirEntry[] = [
  { name: "Models", is_dir: true },
  { name: "model.usda", is_dir: false },
  { name: "bike.usda", is_dir: false },
];

function fileInput(prefix: string) {
  return { open: true, dismissed: false, autocomplete: "file_path" as const, prefix };
}

describe("paletteSuggestions", () => {
  it("filters the listing in hand with no further call", async () => {
    let suggestions: Suggestion[] = [];
    let typedText = "~/";
    const suggestDirEntries = vi.fn(async (_prefix: string) => ({ entries }));
    let indexResetCount = 0;
    const api = createPaletteSuggestions({
      suggestDirEntries,
      fetchManifest: vi.fn(async () => []),
      stageId: () => 1,
      typed: () => typedText,
      onSuggestions: (list) => {
        suggestions = list;
      },
      onIndexReset: () => {
        indexResetCount += 1;
      },
    });

    await api.sync(fileInput("~/"));
    expect(suggestions.map((row) => row.value)).toEqual(["~/Models/", "~/model.usda", "~/bike.usda"]);
    expect(suggestDirEntries).toHaveBeenCalledTimes(1);
    expect(indexResetCount).toBe(1);

    typedText = "~/mod";
    await api.sync(fileInput("~/mod"));
    expect(suggestions.map((row) => row.value)).toEqual(["~/Models/", "~/model.usda"]);
    expect(suggestDirEntries).toHaveBeenCalledTimes(1);
    expect(api.listing).toEqual({ dir: "~/", entries });
  });

  it("asks once for a directory entered mid-typing", async () => {
    let suggestions: Suggestion[] = [];
    let typedText = "~/";
    const suggestDirEntries = vi.fn(async (_prefix: string) => ({ entries }));
    const api = createPaletteSuggestions({
      suggestDirEntries,
      fetchManifest: vi.fn(async () => []),
      stageId: () => 1,
      typed: () => typedText,
      onSuggestions: (list) => {
        suggestions = list;
      },
      onIndexReset: () => {},
    });

    await api.sync(fileInput("~/"));
    expect(suggestDirEntries).toHaveBeenCalledTimes(1);

    typedText = "~/Models/";
    await api.sync(fileInput("~/Models/"));
    expect(suggestDirEntries).toHaveBeenCalledTimes(2);
    expect(suggestDirEntries).toHaveBeenLastCalledWith("~/Models/");
    expect(api.listing?.dir).toBe("~/Models/");

    typedText = "~/Models/m";
    await api.sync(fileInput("~/Models/m"));
    expect(suggestDirEntries).toHaveBeenCalledTimes(2);
    expect(suggestions.map((row) => row.value)).toEqual(["~/Models/Models/", "~/Models/model.usda"]);
  });

  it("drops a late answer for a directory the field has left", async () => {
    let suggestions: Suggestion[] = [];
    let typedText = "~/Models/";
    let index = 7;
    let resolveFetch!: (value: { entries: DirEntry[] }) => void;
    const suggestDirEntries = vi.fn(
      (_prefix: string) =>
        new Promise<{ entries: DirEntry[] }>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const api = createPaletteSuggestions({
      suggestDirEntries,
      fetchManifest: vi.fn(async () => []),
      stageId: () => 1,
      typed: () => typedText,
      onSuggestions: (list) => {
        suggestions = list;
      },
      onIndexReset: () => {
        index = 0;
      },
    });

    const pending = api.sync(fileInput("~/Models/")) as Promise<void>;
    expect(api.generation).toBe(1);

    // The user types into the parent directory before the answer lands.
    typedText = "~/b";
    resolveFetch({ entries });
    await pending;

    expect(api.listing).toBeNull();
    expect(api.pendingDir).toBeNull();
    expect(suggestions).toEqual([]);
    expect(index).toBe(7);
  });
});
