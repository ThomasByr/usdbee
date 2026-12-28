import { untrack } from "svelte";
import { publishStageNotices, type StageNotice, type StageNoticeInput } from "./modalErrors.js";

// Runs publishStageNotices inside an effect so the stage's status and
// composition messages keep feeding the app notice channel. The notice
// callbacks run untracked: their store reads must not subscribe this effect,
// or dismissing a toast would re-publish the same stage notice.
export function watchStageNotices(
  read: () => StageNoticeInput,
  push: (notice: StageNotice) => void,
  openError: (text: string) => void,
): void {
  $effect(() => {
    publishStageNotices(
      read(),
      (notice) => untrack(() => push(notice)),
      (text) => untrack(() => openError(text)),
    );
  });
}
