import { describe, expect, it } from "vitest";
import { createFakeAgent } from "@/lib/agents";
import {
  rollUpCategories,
  validateCategoryPlan,
  CategoryPlanRawSchema,
} from "./category-rollup";
import type { AreaSummary } from "./categories";

const areas: AreaSummary[] = [
  { id: "ID_A", title: "Coverage dashboard", purpose: "Shows what's covered." },
  { id: "ID_B", title: "Live coverage", purpose: "Computes coverage live." },
  { id: "ID_C", title: "Drift detection", purpose: "Checks freshness." },
  { id: "ID_D", title: "Drift repair", purpose: "Fixes stale pages." },
];

const fence = (json: string) => "```json\n" + json + "\n```";

const goodPlan = {
  categories: [
    { title: "Coverage", purpose: "Coverage accounting.", areas: ["A0", "A1"] },
    { title: "Drift", purpose: "Freshness.", areas: ["A2", "A3"] },
  ],
};

describe("validateCategoryPlan (partition contract)", () => {
  const handles = ["A0", "A1", "A2", "A3"];
  const parse = (p: unknown) => CategoryPlanRawSchema.parse(p);

  it("accepts a clean partition", () => {
    expect(validateCategoryPlan(parse(goodPlan), handles)).toEqual([]);
  });

  it("flags an unassigned Area", () => {
    const raw = parse({ categories: [{ title: "Coverage", purpose: "x", areas: ["A0", "A1"] }] });
    const errs = validateCategoryPlan(raw, handles);
    expect(errs.some((e) => e.includes("A2") && e.includes("not assigned"))).toBe(true);
  });

  it("flags a doubly-assigned Area", () => {
    const raw = parse({
      categories: [
        { title: "Coverage", purpose: "x", areas: ["A0", "A1", "A2"] },
        { title: "Drift", purpose: "y", areas: ["A2", "A3"] },
      ],
    });
    expect(validateCategoryPlan(raw, handles).some((e) => e.includes("exactly once"))).toBe(true);
  });

  it("flags an unknown handle", () => {
    const raw = parse({
      categories: [
        { title: "Coverage", purpose: "x", areas: ["A0", "A1"] },
        { title: "Drift", purpose: "y", areas: ["A2", "A3", "A9"] },
      ],
    });
    expect(validateCategoryPlan(raw, handles).some((e) => e.includes("unknown Area"))).toBe(true);
  });

  it("flags a runbook-style title", () => {
    const raw = parse({
      categories: [
        { title: "How coverage works", purpose: "x", areas: ["A0", "A1"] },
        { title: "Drift", purpose: "y", areas: ["A2", "A3"] },
      ],
    });
    expect(validateCategoryPlan(raw, handles).length).toBeGreaterThan(0);
  });
});

describe("rollUpCategories", () => {
  it("resolves handles to page ids on a clean response", async () => {
    const agent = createFakeAgent({ respond: fence(JSON.stringify(goodPlan)) });
    const r = await rollUpCategories({ areas, agent, band: { min: 2, max: 9 } });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.plan.categories).toHaveLength(2);
      expect(r.plan.categories[0].areaIds).toEqual(["ID_A", "ID_B"]);
      expect(r.plan.categories[1].areaIds).toEqual(["ID_C", "ID_D"]);
    }
    expect(agent.calls).toHaveLength(1);
  });

  it("retries with the partition complaint folded into the next prompt", async () => {
    const bad = JSON.stringify({
      categories: [{ title: "Everything", purpose: "x", areas: ["A0", "A1", "A2"] }],
    });
    const agent = createFakeAgent({ respond: [fence(bad), fence(JSON.stringify(goodPlan))] });
    const r = await rollUpCategories({ areas, agent });
    expect(r.ok).toBe(true);
    expect(agent.calls).toHaveLength(2);
    expect(agent.calls[1].prompt).toContain("previous attempt");
  });
});
