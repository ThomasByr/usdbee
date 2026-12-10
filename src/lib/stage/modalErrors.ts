// Turns a stage's messages into notices for the app-wide channel
// (notifications/notificationStore). Composition messages come from openusd via
// StageInfo: notices state a limit the open survived, errors are real
// composition failures. Both pass through verbatim, one notice per line.
import type { NoticeKind } from "../notifications/notificationStore.svelte";

export interface StageNoticeInput {
  status: "idle" | "loading" | "ready" | "error";
  error: string | null;
  compositionErrors: string[];
  compositionNotices?: string[];
}

export interface StageNotice {
  // Stable per message, so a re-run of the producer cannot double-post.
  id: string;
  kind: NoticeKind;
  text: string;
}

function notice(kind: NoticeKind, text: string): StageNotice {
  return { id: `stage:${kind}:${text}`, kind, text };
}

export function stageNotices(input: StageNoticeInput): StageNotice[] {
  if (input.status === "error" && input.error) {
    return [notice("error", "Failed to open stage: " + input.error)];
  }
  return [
    ...(input.compositionNotices ?? []).map((text) => notice("warning", text)),
    ...input.compositionErrors.map((text) => notice("error", text)),
  ];
}
