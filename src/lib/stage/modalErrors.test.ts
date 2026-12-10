// The stage's messages become notices for the app-wide channel: composition
// notices state a limit the open survived, composition errors and a failed open
// are real failures. Texts pass through verbatim; nothing is reworded here.
import { describe, expect, it } from "vitest";

import { stageNotices, type StageNoticeInput } from "./modalErrors";

const base: StageNoticeInput = { status: "idle", error: null, compositionErrors: [] };

describe("stageNotices", () => {
  it("reports nothing for a clean stage", () => {
    expect(stageNotices(base)).toEqual([]);
    expect(stageNotices({ ...base, status: "ready" })).toEqual([]);
    expect(stageNotices({ ...base, status: "loading" })).toEqual([]);
    expect(stageNotices({ ...base, status: "ready", compositionNotices: [] })).toEqual([]);
  });

  it("reports a failed open as one error notice", () => {
    expect(stageNotices({ ...base, status: "error", error: "Invalid stage description" })).toEqual([
      {
        kind: "error",
        text: "Failed to open stage: Invalid stage description",
        id: "stage:error:Failed to open stage: Invalid stage description",
      },
    ]);
  });

  it("prefers the open failure over composition messages", () => {
    expect(
      stageNotices({
        status: "error",
        error: "boom",
        compositionErrors: ["some error"],
        compositionNotices: ["skipped"],
      }),
    ).toEqual([
      { kind: "error", text: "Failed to open stage: boom", id: "stage:error:Failed to open stage: boom" },
    ]);
  });

  it("reports composition notices as warnings", () => {
    const text = "4 files skipped (unsupported format): a.mdl, b.mdl";
    const content = stageNotices({ ...base, status: "ready", compositionNotices: [text] });

    expect(content).toEqual([{ kind: "warning", text, id: `stage:warning:${text}` }]);
  });

  it("reports composition errors as errors, verbatim and one per entry", () => {
    const errors = [
      "Error in </Assets/Leg>[0] while prim </Assets/Leg> — could not resolve reference @missing.usda@",
      "Warning in </Assets/Upper> — unknown variant config",
    ];
    const content = stageNotices({ ...base, status: "ready", compositionErrors: errors });

    expect(content).toEqual(errors.map((text) => ({ kind: "error", text, id: `stage:error:${text}` })));
  });

  it("carries both lists side by side, notices first", () => {
    const content = stageNotices({
      ...base,
      status: "ready",
      compositionErrors: ["real error"],
      compositionNotices: ["notice"],
    });

    expect(content.map((notice) => notice.kind)).toEqual(["warning", "error"]);
    expect(content.map((notice) => notice.text)).toEqual(["notice", "real error"]);
  });

  it("treats a missing notices field as empty (older backend)", () => {
    expect(stageNotices({ ...base, status: "ready", compositionErrors: ["boom"] })).toEqual([
      { kind: "error", text: "boom", id: "stage:error:boom" },
    ]);
  });
});
