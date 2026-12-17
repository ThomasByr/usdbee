// Counts material texture loads and reports progress only after the scene is
// ready and the tracker is handed off. Callbacks are opt-in per generation.
export interface TextureLoadCounts {
  done: number;
  total: number;
}

export interface TextureLoadTrackerCallbacks {
  onProgress(done: number, total: number): void;
  onComplete(): void;
}

export interface TextureLoadTracker {
  begin<T>(load: Promise<T>): Promise<T>;
  handOff(): void;
  snapshot(): TextureLoadCounts;
}

export function createTextureLoadTracker(callbacks: TextureLoadTrackerCallbacks): TextureLoadTracker {
  let done = 0;
  let total = 0;
  let started = false;
  let completed = false;

  const settle = () => {
    done++;
    if (!started) return;
    callbacks.onProgress(done, total);
    if (done === total && !completed) {
      completed = true;
      callbacks.onComplete();
    }
  };

  return {
    begin(load) {
      total++;
      return load.then(
        (value) => {
          settle();
          return value;
        },
        (error) => {
          settle();
          throw error;
        },
      );
    },
    handOff() {
      if (started || done >= total) return;
      started = true;
      callbacks.onProgress(done, total);
    },
    snapshot() {
      return { done, total };
    },
  };
}
