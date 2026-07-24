import { describe, expect, it } from "vitest";
import { createFakeAgent } from "@/lib/agents";
import {
  buildCategoryRollupPrompt,
  rollUpCategories,
  validateCategoryPlan,
  CategoryPlanRawSchema,
} from "./category-rollup";
import type { CategorizationPageSummary } from "./categories";

const pages: CategorizationPageSummary[] = [
  { id: "ID_A", title: "Coverage dashboard", purpose: "Shows what's covered.", role: "area" },
  { id: "ID_B", title: "Live coverage", purpose: "Computes coverage live.", role: "content" },
  { id: "ID_C", title: "Drift detection", purpose: "Checks freshness.", role: "area" },
  { id: "ID_D", title: "Drift repair", purpose: "Fixes stale pages.", role: "content" },
];

const fence = (json: string) => "```json\n" + json + "\n```";

const goodPlan = {
  categories: [
    { title: "Coverage", purpose: "Coverage accounting.", pages: ["P0", "P1"] },
    { title: "Drift", purpose: "Freshness.", pages: ["P2", "P3"] },
  ],
};

describe("validateCategoryPlan (partition contract)", () => {
  const handles = ["P0", "P1", "P2", "P3"];
  const parse = (p: unknown) => CategoryPlanRawSchema.parse(p);

  it("accepts a clean partition", () => {
    expect(validateCategoryPlan(parse(goodPlan), handles)).toEqual([]);
  });

  it("flags an unassigned Area", () => {
    const raw = parse({ categories: [{ title: "Coverage", purpose: "x", pages: ["P0", "P1"] }] });
    const errs = validateCategoryPlan(raw, handles);
    expect(errs.some((e) => e.includes("P2") && e.includes("not assigned"))).toBe(true);
  });

  it("flags a doubly-assigned Area", () => {
    const raw = parse({
      categories: [
        { title: "Coverage", purpose: "x", pages: ["P0", "P1", "P2"] },
        { title: "Drift", purpose: "y", pages: ["P2", "P3"] },
      ],
    });
    expect(validateCategoryPlan(raw, handles).some((e) => e.includes("exactly once"))).toBe(true);
  });

  it("flags an unknown handle", () => {
    const raw = parse({
      categories: [
        { title: "Coverage", purpose: "x", pages: ["P0", "P1"] },
        { title: "Drift", purpose: "y", pages: ["P2", "P3", "P9"] },
      ],
    });
    expect(validateCategoryPlan(raw, handles).some((e) => e.includes("unknown Page"))).toBe(true);
  });

  it("reads the band as Pages per Category, not number of Categories", () => {
    // 10 Pages in one shelf breaks the ceiling; 10 shelves of one Page do not —
    // the count of Categories is not what the band bounds. A thin shelf is a
    // rebalance *proposal* (ADR-0032), so it must not fail the plan.
    const many = Array.from({ length: 10 }, (_, i) => `P${i}`);
    const oneBigShelf = parse({
      categories: [{ title: "Everything", purpose: "x", pages: many }],
    });
    expect(validateCategoryPlan(oneBigShelf, many).some((e) => e.includes("9 or fewer"))).toBe(true);
    const shelfPerPage = parse({
      categories: many.map((h) => ({ title: `Shelf ${h}`, purpose: "x", pages: [h] })),
    });
    expect(validateCategoryPlan(shelfPerPage, many)).toEqual([]);
  });

  it("flags a runbook-style title", () => {
    const raw = parse({
      categories: [
        { title: "How coverage works", purpose: "x", pages: ["P0", "P1"] },
        { title: "Drift", purpose: "y", pages: ["P2", "P3"] },
      ],
    });
    expect(validateCategoryPlan(raw, handles).length).toBeGreaterThan(0);
  });
});

describe("buildCategoryRollupPrompt", () => {
  it("states the band as Pages per Category — the same thing the validator checks", () => {
    const prompt = buildCategoryRollupPrompt({ pages, band: { min: 2, max: 9 } });
    expect(prompt).toContain("each hold **2–9 Pages**");
    // The old wording bounded the *number of Categories*, which no validator
    // checks and which contradicts the band on any large wiki.
    expect(prompt).not.toContain("2–9 Categories");
  });
});

describe("rollUpCategories", () => {
  it("resolves handles to page ids on a clean response", async () => {
    const agent = createFakeAgent({ respond: fence(JSON.stringify(goodPlan)) });
    const r = await rollUpCategories({ pages, agent, band: { min: 2, max: 9 } });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.plan.categories).toHaveLength(2);
      expect(r.plan.categories[0].pageIds).toEqual(["ID_A", "ID_B"]);
      expect(r.plan.categories[1].pageIds).toEqual(["ID_C", "ID_D"]);
    }
    expect(agent.calls).toHaveLength(1);
  });

  it("retries with the partition complaint folded into the next prompt", async () => {
    const bad = JSON.stringify({
      categories: [{ title: "Everything", purpose: "x", pages: ["P0", "P1", "P2"] }],
    });
    const agent = createFakeAgent({ respond: [fence(bad), fence(JSON.stringify(goodPlan))] });
    const r = await rollUpCategories({ pages, agent });
    expect(r.ok).toBe(true);
    expect(agent.calls).toHaveLength(2);
    expect(agent.calls[1].prompt).toContain("previous attempt");
  });
});
