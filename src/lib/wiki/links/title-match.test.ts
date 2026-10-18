import { describe, it, expect } from "vitest";
import { tokenize, overlapCoefficient } from "./title-match";

describe("tokenize", () => {
  it("lowercases, splits, and drops stopwords + short noise", () => {
    expect([...tokenize("How the Drift-detection module works")].sort()).toEqual([
      "detection",
      "drift",
      "works",
    ]);
  });
});

describe("overlapCoefficient", () => {
  it("is |A∩B| / min(|A|,|B|), so a subset scores 1", () => {
    const a = new Set(["drift", "detection"]);
    const b = new Set(["drift", "detection", "module"]);
    expect(overlapCoefficient(a, b)).toBe(1);
  });

  it("is 0 when either side is empty", () => {
    expect(overlapCoefficient(new Set(), new Set(["x"]))).toBe(0);
  });
});
