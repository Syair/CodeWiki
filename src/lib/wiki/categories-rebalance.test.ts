import { describe, it, expect } from "vitest";
import { matchCategories } from "./categories-rebalance";

describe("matchCategories (id-preserving rebalance)", () => {
  it("preserves a Category's id when its membership is mostly stable", () => {
    const existing = [
      { id: "CAT_COV", areaIds: ["a1", "a2"] },
      { id: "CAT_DRIFT", areaIds: ["a3", "a4"] },
    ];
    // A new area a5 joined coverage; groupings otherwise unchanged.
    const proposed = [{ areaIds: ["a1", "a2", "a5"] }, { areaIds: ["a3", "a4"] }];
    const { matches, dissolved } = matchCategories(existing, proposed);
    expect(matches).toEqual(["CAT_COV", "CAT_DRIFT"]);
    expect(dissolved).toEqual([]);
  });

  it("marks a grouping with no overlap as new", () => {
    const existing = [{ id: "CAT_A", areaIds: ["a1", "a2"] }];
    const proposed = [{ areaIds: ["a1", "a2"] }, { areaIds: ["b1", "b2"] }];
    const { matches, dissolved } = matchCategories(existing, proposed);
    expect(matches).toEqual(["CAT_A", null]);
    expect(dissolved).toEqual([]);
  });

  it("dissolves an existing Category nothing claims", () => {
    const existing = [
      { id: "CAT_A", areaIds: ["a1"] },
      { id: "CAT_GONE", areaIds: ["x1", "x2"] },
    ];
    const proposed = [{ areaIds: ["a1", "a2"] }];
    const { matches, dissolved } = matchCategories(existing, proposed);
    expect(matches).toEqual(["CAT_A"]);
    expect(dissolved).toEqual(["CAT_GONE"]);
  });

  it("claims each existing Category at most once, best overlap wins", () => {
    const existing = [{ id: "CAT_A", areaIds: ["a1", "a2", "a3"] }];
    // Two proposals overlap CAT_A; the stronger (2/3) takes it, the other is new.
    const proposed = [{ areaIds: ["a1"] }, { areaIds: ["a2", "a3"] }];
    const { matches } = matchCategories(existing, proposed);
    expect(matches[1]).toBe("CAT_A");
    expect(matches[0]).toBeNull();
  });

  it("is a pure seed (all new) when there are no existing Categories", () => {
    const proposed = [{ areaIds: ["a1"] }, { areaIds: ["a2"] }];
    expect(matchCategories([], proposed)).toEqual({ matches: [null, null], dissolved: [] });
  });
});
