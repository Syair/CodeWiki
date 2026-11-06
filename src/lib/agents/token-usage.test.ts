import { describe, it, expect } from "vitest";
import {
  estimateTokens,
  emptyBucket,
  emptyUsage,
  bucketTotal,
  recordCall,
} from "./token-usage";

describe("estimateTokens", () => {
  it("is zero for empty input", () => {
    expect(estimateTokens("")).toBe(0);
  });

  it("approximates ~4 chars per token, rounding up", () => {
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2); // ceil(5/4)
    expect(estimateTokens("a".repeat(4000))).toBe(1000);
  });

  it("is monotonic in length", () => {
    expect(estimateTokens("a".repeat(100))).toBeLessThan(
      estimateTokens("a".repeat(200)),
    );
  });
});

describe("buckets", () => {
  it("start empty", () => {
    expect(emptyBucket()).toEqual({ calls: 0, promptTokens: 0, outputTokens: 0 });
    expect(emptyUsage()).toEqual({
      planning: { calls: 0, promptTokens: 0, outputTokens: 0 },
      generation: { calls: 0, promptTokens: 0, outputTokens: 0 },
    });
  });

  it("bucketTotal sums prompt + output", () => {
    expect(bucketTotal({ calls: 2, promptTokens: 30, outputTokens: 12 })).toBe(42);
  });

  it("recordCall folds one call's estimates in place and counts the call", () => {
    const b = emptyBucket();
    recordCall(b, { prompt: "a".repeat(40), output: "b".repeat(20) });
    expect(b).toEqual({ calls: 1, promptTokens: 10, outputTokens: 5 });
    recordCall(b, { prompt: "a".repeat(8), output: "" });
    expect(b).toEqual({ calls: 2, promptTokens: 12, outputTokens: 5 });
  });

  it("prefers exact provider usage when an API Agent reports it", () => {
    const b = emptyBucket();
    recordCall(b, {
      prompt: "short",
      output: "short",
      usage: { inputTokens: 123, outputTokens: 45 },
    });
    expect(b).toEqual({
      calls: 1,
      promptTokens: 123,
      outputTokens: 45,
      measuredCalls: 1,
    });
  });

  it("keeps planning and generation independent", () => {
    const u = emptyUsage();
    recordCall(u.planning, { prompt: "a".repeat(40), output: "" });
    expect(bucketTotal(u.planning)).toBe(10);
    expect(bucketTotal(u.generation)).toBe(0);
  });
});
