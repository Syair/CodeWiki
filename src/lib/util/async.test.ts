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
