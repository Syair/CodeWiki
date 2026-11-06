import { describe, it, expect } from "vitest";
import { tokenize } from "./title-match";

describe("tokenize", () => {
  it("lowercases, splits, and drops stopwords + short noise", () => {
    expect([...tokenize("How the Drift-detection module works")].sort()).toEqual([
      "detection",
      "drift",
      "works",
    ]);
  });

  it("treats a non-ASCII letter as a separator, as title matching always has", () => {
    expect([...tokenize("Café routing")].sort()).toEqual(["caf", "routing"]);
  });
});
