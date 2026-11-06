import { describe, expect, it } from "vitest";
import { mapBounded } from "./async";

/** Resolve after `ms`, recording peak concurrency in a shared counter. */
function tracker() {
  const state = { inFlight: 0, peak: 0 };
  return {
    state,
    run: async <T>(work: () => Promise<T> | T): Promise<T> => {
      state.inFlight += 1;
      state.peak = Math.max(state.peak, state.inFlight);
      try {
        return await work();
      } finally {
        state.inFlight -= 1;
      }
    },
  };
}

describe("mapBounded", () => {
  it("preserves input order regardless of completion order", async () => {
    const items = [30, 5, 20, 1, 10];
    const out = await mapBounded(items, 3, async (ms, index) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return `${index}:${ms}`;
    });
    expect(out).toEqual(["0:30", "1:5", "2:20", "3:1", "4:10"]);
  });

  it("never exceeds the limit, even when work resolves out of order", async () => {
    const { state, run } = tracker();
    await mapBounded(Array.from({ length: 40 }, (_, i) => i), 4, (i) =>
      run(() => new Promise((resolve) => setTimeout(resolve, i % 5))),
    );
    expect(state.peak).toBeLessThanOrEqual(4);
    expect(state.peak).toBe(4);
    expect(state.inFlight).toBe(0);
  });

  it("starts no more workers than there are items", async () => {
    const { state, run } = tracker();
    const out = await mapBounded([1, 2], 16, (n) => run(() => n * 2));
    expect(out).toEqual([2, 4]);
    expect(state.peak).toBeLessThanOrEqual(2);
  });

  it("returns an empty array for no items and never calls the mapper", async () => {
    let calls = 0;
    const out = await mapBounded([], 4, async () => {
      calls += 1;
      return 1;
    });
    expect(out).toEqual([]);
    expect(calls).toBe(0);
  });

  it("propagates a mapper rejection instead of swallowing it", async () => {
    const seen: number[] = [];
    await expect(
      mapBounded([1, 2, 3, 4], 2, async (n) => {
        seen.push(n);
        if (n === 2) throw new Error("boom");
        return n;
      }),
    ).rejects.toThrow("boom");
    // The failing item was reached; how many siblings the other workers had
    // already claimed is deliberately unspecified. Callers that must survive
    // one bad item catch inside their own mapper.
    expect(seen).toContain(2);
  });

  it("runs one at a time rather than starting no worker for a limit below one", async () => {
    const { state, run } = tracker();
    await expect(mapBounded([1, 2, 3], 0, (n) => run(() => n))).resolves.toEqual([1, 2, 3]);
    await expect(mapBounded([1, 2], Number.NaN, (n) => run(() => n))).resolves.toEqual([1, 2]);
    expect(state.peak).toBe(1);
  });

  it("stops launching new work once the signal aborts", async () => {
    const controller = new AbortController();
    const seen: number[] = [];
    const out = await mapBounded(
      [1, 2, 3, 4, 5, 6],
      1,
      async (n) => {
        seen.push(n);
        if (n === 2) controller.abort();
        return n;
      },
      { signal: controller.signal },
    );
    expect(seen).toEqual([1, 2]);
    // Slots the abort skipped stay empty — the array keeps its input length.
    expect(out.length).toBe(6);
    expect(out[0]).toBe(1);
    expect(out[2]).toBeUndefined();
  });
});

describe("mapBounded with settle all", () => {
  const settleAll = <T, R>(
    items: readonly T[],
    limit: number,
    fn: (item: T, index: number) => Promise<R>,
  ) => mapBounded(items, limit, fn, { settle: "all" });

  it("bounds work, preserves input order, and settles every item before the earliest error", async () => {
    let active = 0;
    let peak = 0;
    const settled: number[] = [];
    let releaseFirstWave!: () => void;
    const firstWave = new Promise<void>((resolve) => {
      releaseFirstWave = resolve;
    });
    let firstWaveStarted = 0;
    const output = await settleAll(
      Array.from({ length: 10 }, (_, index) => index),
      3,
      async (item) => {
        active += 1;
        peak = Math.max(peak, active);
        if (item < 3) {
          firstWaveStarted += 1;
          if (firstWaveStarted === 3) releaseFirstWave();
          await firstWave;
        }
        active -= 1;
        settled.push(item);
        return item * 2;
      },
    );
    expect(output).toEqual([0, 2, 4, 6, 8, 10, 12, 14, 16, 18]);
    expect(peak).toBe(3);
    expect(settled).toHaveLength(10);

    active = 0;
    peak = 0;
    settled.length = 0;
    let releaseEarliest!: () => void;
    const earliestGate = new Promise<void>((resolve) => {
      releaseEarliest = resolve;
    });
    let releaseLater!: () => void;
    const laterGate = new Promise<void>((resolve) => {
      releaseLater = resolve;
    });
    let resolveOthers!: () => void;
    const othersDone = new Promise<void>((resolve) => {
      resolveOthers = resolve;
    });
    let resolveNonzero!: () => void;
    const nonzeroDone = new Promise<void>((resolve) => {
      resolveNonzero = resolve;
    });
    let nonzeroSettled = 0;
    const rejected = settleAll(
      Array.from({ length: 10 }, (_, index) => index),
      3,
      async (item) => {
        active += 1;
        peak = Math.max(peak, active);
        if (item === 0) await earliestGate;
        if (item === 1) {
          await laterGate;
          await Promise.reject(new Error("later")).finally(() => {
            active -= 1;
            settled.push(item);
            nonzeroSettled += 1;
            if (nonzeroSettled === 9) resolveNonzero();
          });
          return item;
        }
        active -= 1;
        settled.push(item);
        if (item === 0) throw new Error("earliest");
        nonzeroSettled += 1;
        if (nonzeroSettled === 8) resolveOthers();
        return item;
      },
    );
    // The later failure settles first; the earliest one must still surface.
    await othersDone;
    releaseLater();
    await nonzeroDone;
    releaseEarliest();
    await expect(rejected).rejects.toThrow("earliest");
    expect(peak).toBe(3);
    expect(settled).toHaveLength(10);
  });
});
