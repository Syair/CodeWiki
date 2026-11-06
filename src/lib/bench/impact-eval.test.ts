import { describe, expect, it } from "vitest";
import { planImpact, resolveImpactPolicy, type ImpactPlan, type SelectedPage } from "@/lib/wiki/freshness/impact";
import { IMPACT_PRESETS, missingGold, poolScores, scorePlan } from "./impact-eval";

function listed(...slugs: string[]): SelectedPage[] {
  return slugs.map((slug) => ({ slug, id: null, reason: "direct-stale", confidence: 1, evidence: [] }));
}

/** A plan with the given lists and estimate, on top of an empty real plan. */
function planWith(lists: { selected?: string[]; review?: string[]; revalidate?: string[] }, agentCalls = 0): ImpactPlan {
  const base = planImpact({ revision: { before: "a", after: "b" }, changes: [], pages: [], importers: new Map() });
  return {
    ...base,
    selected: listed(...(lists.selected ?? [])),
    review: listed(...(lists.review ?? [])),
    revalidate: listed(...(lists.revalidate ?? [])),
    estimate: { ...base.estimate, agentCalls, inputTokens: agentCalls * 1000 },
  };
}

describe("scorePlan", () => {
  const gold = { affected: ["A", "B", "C", "D"], unaffected: ["U"] };
  const plan = planWith({ selected: ["A", "U", "X"], review: ["B"], revalidate: ["C"] }, 2);

  it("counts only a refreshed Page toward recall: reviewed and revalidated affected Pages are misses", () => {
    const score = scorePlan("p", plan, gold);
    expect(score.truePositives).toEqual(["A"]);
    expect(score.falseNegatives).toEqual(["B", "C", "D"]);
    expect(score.recall).toBe(0.25);
  });

  it("counts a reviewed Page as surfaced, and a revalidated one as not", () => {
    const score = scorePlan("p", plan, gold);
    expect(score.reviewed).toEqual(["B"]);
    expect(score.revalidated).toEqual(["C"]);
    expect(score.unsurfaced).toEqual(["C", "D"]);
  });

  it("keeps unlabeled Pages out of precision, and lists them", () => {
    const score = scorePlan("p", plan, gold);
    expect(score.falsePositives).toEqual(["U"]);
    expect(score.unlabeled).toEqual(["X"]);
    expect(score.precision).toBe(0.5);
  });

  it("carries the plan's estimate and fallback", () => {
    expect(scorePlan("p", plan, gold)).toMatchObject({ policy: "p", agentCalls: 2, inputTokens: 2000, fallback: null });
  });

  it("scores recall 1 when nothing is affected, and leaves precision undefined with nothing labeled", () => {
    const none = { affected: [], unaffected: ["U"] };
    expect(scorePlan("p", planWith({ selected: ["U"] }), none)).toMatchObject({ recall: 1, precision: 0 });
    expect(scorePlan("p", planWith({}), none)).toMatchObject({ recall: 1, precision: null });
    expect(scorePlan("p", planWith({ selected: ["X"] }), none)).toMatchObject({ precision: null, unlabeled: ["X"] });
  });
});

describe("poolScores", () => {
  it("sums counts over cases and takes ratios over the sums, not the mean of ratios", () => {
    const one = scorePlan("p", planWith({ selected: ["A", "U"], review: ["B"] }, 2), { affected: ["A", "B"], unaffected: ["U"] });
    const two = scorePlan("p", planWith({ selected: ["C", "X"] }, 1), { affected: ["C"], unaffected: [] });
    const three = scorePlan("p", planWith({}), { affected: ["D"], unaffected: [] });
    expect(poolScores([one, two, three])).toEqual({
      affected: 4,
      truePositives: 2,
      falseNegatives: 2,
      falsePositives: 1,
      refreshRecall: 0.5,
      surfacedRecall: 0.75,
      precision: 2 / 3,
      unlabeled: 1,
      refreshed: 4,
      agentCalls: 3,
      revalidated: 0,
      reviewed: 1,
      fallbacks: 0,
    });
  });

  it("leaves every ratio undefined when gold names no affected Page and nothing is labeled", () => {
    expect(poolScores([scorePlan("p", planWith({}), { affected: [], unaffected: [] })])).toMatchObject({
      refreshRecall: null,
      surfacedRecall: null,
      precision: null,
    });
  });
});

describe("missingGold", () => {
  it("names every gold slug, affected or unaffected, that is no Page", () => {
    const slugs = new Set(["a", "b"]);
    expect(missingGold({ affected: ["a", "z"], unaffected: ["b", "y", "z"] }, slugs)).toEqual(["y", "z"]);
    expect(missingGold({ affected: ["a"], unaffected: ["b"] }, slugs)).toEqual([]);
  });
});

describe("IMPACT_PRESETS", () => {
  it("names the production default as closure-review, which the replay plans in its place", () => {
    expect(resolveImpactPolicy(IMPACT_PRESETS.default)).toEqual(resolveImpactPolicy(IMPACT_PRESETS["closure-review"]));
  });

  it("gives every other preset a policy of its own", () => {
    const policies = Object.entries(IMPACT_PRESETS)
      .filter(([name]) => name !== "default")
      .map(([, preset]) => JSON.stringify(resolveImpactPolicy(preset)));
    expect(new Set(policies).size).toBe(policies.length);
  });
});
