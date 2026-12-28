// The app-side resolver dependencies: the one place that knows the IPC command
// and its argument names, so a load and the appearance popover cannot drift.

import { getMtlxDocument } from "#lib/platform/commands.js";
import type { MtlxResolverDeps } from "./resolve";

export function mtlxDeps(stageId: number): MtlxResolverDeps {
  return {
    fetchDocument: (filePath: string) => getMtlxDocument(stageId, filePath),
  };
}
