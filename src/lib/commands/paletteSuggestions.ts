import { dirKey, filterDirEntries, filterPrimPaths, type Suggestion } from "#lib/utils/palette.js";
import type { RenderNode } from "#lib/stage/types.js";

export interface DirEntry {
  name: string;
  is_dir: boolean;
}

export interface PaletteSuggestionDeps {
  suggestDirEntries: (prefix: string) => Promise<{ entries?: DirEntry[] }>;
  fetchManifest: () => Promise<RenderNode[]>;
  stageId: () => number;
  typed: () => string;
  onSuggestions: (suggestions: Suggestion[]) => void;
  onIndexReset: () => void;
}

export interface SuggestionInput {
  open: boolean;
  dismissed: boolean;
  autocomplete: "prim_path" | "file_path" | null;
  prefix: string;
}

function primPaths(nodes: RenderNode[], out: string[] = []): string[] {
  for (const node of nodes) {
    out.push(node.path);
    primPaths(node.children, out);
  }
  return out;
}

export function createPaletteSuggestions(deps: PaletteSuggestionDeps) {
  // Last-wins token: a slow suggestion response for old text is dropped.
  let generation = 0;
  // The last directory listing, unproxied on purpose, plus the directory whose
  // listing is on the wire. One listing only: the backend caps it at 500 rows.
  let listing: { dir: string; entries: DirEntry[] } | null = null;
  let pendingDir: string | null = null;
  let manifestCache: { stageId: number; paths: string[] } | null = null;

  async function loadFilePaths(prefix: string, dir: string): Promise<void> {
    pendingDir = dir;
    try {
      const answer = await deps.suggestDirEntries(prefix);
      const now = deps.typed();
      // Typing may have left this directory meanwhile: the rows must not
      // repaint and the cache must not hold a listing the field no longer shows.
      if (dirKey(now) !== dir) return;
      listing = { dir, entries: answer.entries ?? [] };
      deps.onSuggestions(filterDirEntries(now, listing.entries));
      deps.onIndexReset();
    } catch {
      if (dirKey(deps.typed()) === dir) deps.onSuggestions([]);
    } finally {
      if (pendingDir === dir) pendingDir = null;
    }
  }

  async function loadPrimPaths(prefix: string, gen: number): Promise<void> {
    const stageId = deps.stageId();
    try {
      if (manifestCache?.stageId !== stageId) {
        manifestCache = { stageId, paths: primPaths(await deps.fetchManifest()) };
      }
      if (gen !== generation) return;
      deps.onSuggestions(filterPrimPaths(prefix, manifestCache.paths));
    } catch {
      if (gen === generation) deps.onSuggestions([]);
    }
    deps.onIndexReset();
  }

  function sync(input: SuggestionInput): Promise<void> | void {
    generation += 1;
    const gen = generation;
    if (!input.open || input.dismissed || !input.autocomplete) {
      deps.onSuggestions([]);
      // A closed palette must not serve a listing it read in an earlier session.
      if (!input.open) listing = null;
      return;
    }
    const prefix = input.prefix;
    if (input.autocomplete === "prim_path") {
      return loadPrimPaths(prefix, gen);
    }
    // No timer: filter the listing in hand, or ask for this directory once.
    const dir = dirKey(prefix);
    if (listing?.dir === dir) {
      deps.onSuggestions(filterDirEntries(prefix, listing.entries));
      deps.onIndexReset();
      return;
    }
    if (pendingDir !== dir) return loadFilePaths(prefix, dir);
  }

  return {
    sync,
    get generation() {
      return generation;
    },
    get listing() {
      return listing;
    },
    get pendingDir() {
      return pendingDir;
    },
    get manifestCache() {
      return manifestCache;
    },
  };
}
