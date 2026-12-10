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

// A failed open is the failure of an action the user just took, so it keeps the
// blocking modal: a corner toast would fade while the eye is at the file picker.
// Everything else the stage reports is a notice.
export function publishStageNotices(
  input: StageNoticeInput,
  push: (notice: StageNotice) => void,
  fail: (text: string) => void,
): void {
  const notices = stageNotices(input);
  if (input.status === "error" && input.error) {
    fail(notices[0].text);
    return;
  }
  for (const entry of notices) push(entry);
}
