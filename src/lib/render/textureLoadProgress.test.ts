// Tracker tests use explicit promise control, no timers.
import { describe, expect, it, vi } from "vitest";
import { createTextureLoadTracker } from "./textureLoadProgress";

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createTextureLoadTracker", () => {
  it("fires nothing before handOff", async () => {
    const onProgress = vi.fn();
    const onComplete = vi.fn();
    const tracker = createTextureLoadTracker({ onProgress, onComplete });
    const d = deferred();
    const load = tracker.begin(d.promise);
    d.resolve();
    await load;
    expect(onProgress).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
    expect(tracker.snapshot()).toEqual({ done: 1, total: 1 });
  });

  it("counts resolves and rejections and preserves values/errors", async () => {
    const onProgress = vi.fn();
    const tracker = createTextureLoadTracker({ onProgress, onComplete: () => {} });
    const ok = tracker.begin(Promise.resolve(42));
    const err = new Error("boom");
    const bad = tracker.begin(Promise.reject(err));
    tracker.handOff();
    await expect(ok).resolves.toBe(42);
    await expect(bad).rejects.toBe(err);
    expect(onProgress).toHaveBeenLastCalledWith(2, 2);
  });

  it("reports immediately on handOff and then on each settle, complete once", async () => {
    const onProgress = vi.fn();
    const onComplete = vi.fn();
    const tracker = createTextureLoadTracker({ onProgress, onComplete });
    const a = deferred();
    const b = deferred();
    void tracker.begin(a.promise);
    void tracker.begin(b.promise);
    tracker.handOff();
    expect(onProgress).toHaveBeenCalledExactlyOnceWith(0, 2);
    a.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(onProgress).toHaveBeenLastCalledWith(1, 2);
    b.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(onProgress).toHaveBeenLastCalledWith(2, 2);
    expect(onComplete).toHaveBeenCalledOnce();
  });

  it("does nothing on handOff when empty", () => {
    const onProgress = vi.fn();
    const onComplete = vi.fn();
    const tracker = createTextureLoadTracker({ onProgress, onComplete });
    tracker.handOff();
    expect(onProgress).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it("ignores repeated handOff while pending", () => {
    const onProgress = vi.fn();
    const onComplete = vi.fn();
    const tracker = createTextureLoadTracker({ onProgress, onComplete });
    void tracker.begin(Promise.resolve());
    // Not awaited, so still pending: handOff reports then duplicate is ignored.
    tracker.handOff();
    tracker.handOff();
    expect(onProgress).toHaveBeenCalledOnce();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it("does nothing on handOff when all loads already settled", async () => {
    const onProgress = vi.fn();
    const onComplete = vi.fn();
    const tracker = createTextureLoadTracker({ onProgress, onComplete });
    await tracker.begin(Promise.resolve());
    tracker.handOff();
    expect(onProgress).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
    expect(tracker.snapshot()).toEqual({ done: 1, total: 1 });
  });
});
