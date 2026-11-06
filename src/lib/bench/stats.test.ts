import { describe, expect, it } from "vitest";

import { costOf, mean, percentile, TOKEN_PRICES } from "./stats";

describe("percentile", () => {
  it("is nearest-rank: a value some trial actually had, never an interpolation", () => {
    expect(percentile([4, 1, 3, 2], 0.5)).toBe(3);
    expect(percentile([5, 1, 9, 3, 7], 0.5)).toBe(5);
    expect(percentile([5, 1, 9, 3, 7], 0.95)).toBe(9);
  });

  it("keeps p = 1 in range", () => {
    expect(percentile([1, 2, 3], 1)).toBe(3);
  });

  it("is NaN for no values, so an empty arm cannot read as a fast one", () => {
    expect(percentile([], 0.5)).toBeNaN();
    expect(mean([])).toBeNaN();
  });
});

describe("costOf", () => {
  it("prices cached input at the hit price and the rest of the input at the miss price", () => {
    const price = { cacheHit: 1, cacheMiss: 10, output: 100 };
    expect(costOf({ inputTokens: 3_000_000, cachedInputTokens: 1_000_000, outputTokens: 1_000_000 }, price)).toBe(121);
    expect(costOf({ inputTokens: 1_000_000, outputTokens: 0 }, price)).toBe(10);
  });

  it("knows the price the qa studies costed their arms with", () => {
    expect(TOKEN_PRICES["deepseek-v4-flash"]).toEqual({ cacheHit: 0.006, cacheMiss: 0.3, output: 1.2 });
  });
});
