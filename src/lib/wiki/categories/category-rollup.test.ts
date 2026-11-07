import { describe, expect, it } from "vitest";
import {
  buildCategoryRollupPrompt,
  rollUpCategories,
  validateCategoryPlan,
  CategoryPlanRawSchema,
} from "./category-rollup";
import type { CategorizationPageSummary } from "./categories";
import { createFakeAgent } from "@/test/agents";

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

  it("treats the Category band as guidance, not partition correctness", () => {
    const many = Array.from({ length: 10 }, (_, i) => `P${i}`);
    const oneBigShelf = parse({
      categories: [{ title: "Everything", purpose: "x", pages: many }],
    });
    expect(validateCategoryPlan(oneBigShelf, many)).toEqual([]);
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
  it("states the Page band as semantic guidance rather than a hard limit", () => {
    const prompt = buildCategoryRollupPrompt({ pages, band: { min: 2, max: 9 } });
    expect(prompt).toContain("Aim for **2–9 Pages** per Category");
    expect(prompt).toContain("semantic coherence");
    expect(prompt).not.toContain("2–9 Categories");
  });
});

describe("rollUpCategories", () => {
  it("resolves handles to page ids on a clean response", async () => {
    const agent = createFakeAgent({ respond: fence(JSON.stringify(goodPlan)) });
    const r = await rollUpCategories({ cwd: process.cwd(), pages, agent, band: { min: 2, max: 9 } });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.plan.categories).toHaveLength(2);
      expect(r.plan.categories[0].pageIds).toEqual(["ID_A", "ID_B"]);
      expect(r.plan.categories[1].pageIds).toEqual(["ID_C", "ID_D"]);
    }
    expect(agent.calls).toHaveLength(1);
  });

  it("attributes its cost and failures to the categorize stage", async () => {
    const agent = createFakeAgent({ respond: fence(JSON.stringify(goodPlan)) });
    await rollUpCategories({ cwd: process.cwd(), pages, agent });
    // Unlabelled, the one stage that can redden a finished run landed in the
    // telemetry "other" bucket — invisible in the cost breakdown.
    expect(agent.calls[0].opts.attribution).toEqual({ stage: "categorize" });
  });

  it("accepts a coherent 10-Page shelf with a technical gerund title", async () => {
    const tenPages: CategorizationPageSummary[] = Array.from({ length: 10 }, (_, i) => ({
      id: `ID_${i}`,
      title: `Page ${i}`,
      purpose: `Documents UI concern ${i}.`,
      role: "content" as const,
    }));
    const response = {
      categories: [{
        title: "Rendering & UI components",
        purpose: "The rendering system and its reusable interface components.",
        pages: tenPages.map((_, i) => `P${i}`),
      }],
    };
    const agent = createFakeAgent({ respond: fence(JSON.stringify(response)) });

    const result = await rollUpCategories({
      cwd: process.cwd(),
      pages: tenPages,
      agent,
      band: { min: 2, max: 9 },
      maxAttempts: 1,
    });

    expect(result.ok).toBe(true);
    expect(agent.calls).toHaveLength(1);
  });

  it("retries with the partition complaint folded into the next prompt", async () => {
    const bad = JSON.stringify({
      categories: [{ title: "Everything", purpose: "x", pages: ["P0", "P1", "P2"] }],
    });
    const agent = createFakeAgent({ respond: [fence(bad), fence(JSON.stringify(goodPlan))] });
    const r = await rollUpCategories({ cwd: process.cwd(), pages, agent });
    expect(r.ok).toBe(true);
    expect(agent.calls).toHaveLength(2);
    expect(agent.calls[1].prompt).toContain("previous attempt");
  });
});
