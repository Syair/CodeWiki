import { describe, expect, it } from "vitest";
import { buildCoveragePlanPrompt } from "./outline-prompts";
import type { PageSummary } from "./read";

/**
 * Unit tests for the Coverage-scoped planning prompt (COD-69). The prompt is
 * the contract between the derived Gap-list scope and the outline agent, so we
 * pin the load-bearing instructions: the target list, the "coherent, not
 * one-per-file" framing, the duplicate-prevention block, and that `overview` is
 * excluded (Area roots are owned by the bootstrap partition, not planning).
 */

const target = (path: string, degree: number, tier: "unmapped" | "mapped") => ({
  path,
  degree,
  tier,
});

const page = (title: string, type: PageSummary["type"]): PageSummary =>
  ({ title, type }) as PageSummary;

describe("buildCoveragePlanPrompt", () => {
  it("lists every target with its degree and tier, most-important-first", () => {
    const prompt = buildCoveragePlanPrompt({
      targets: [target("src/a.ts", 12, "unmapped"), target("src/b.ts", 3, "mapped")],
      existingPages: [],
    });
    expect(prompt).toContain("Target files to cover (2)");
    expect(prompt).toContain("`src/a.ts` (degree 12, unmapped)");
    expect(prompt).toContain("`src/b.ts` (degree 3, mapped)");
    // a.ts (higher degree) appears before b.ts
    expect(prompt.indexOf("src/a.ts")).toBeLessThan(prompt.indexOf("src/b.ts"));
  });

  it("frames the task as coherent grouping, not one page per file", () => {
    const prompt = buildCoveragePlanPrompt({
      targets: [target("src/a.ts", 1, "unmapped")],
      existingPages: [],
    });
    expect(prompt).toMatch(/NOT a request for one page per file/i);
    expect(prompt).toMatch(/coherent Flows and Modules/i);
  });

  it("excludes overview from the proposable types", () => {
    const prompt = buildCoveragePlanPrompt({
      targets: [target("src/a.ts", 1, "unmapped")],
      existingPages: [],
    });
    expect(prompt).toMatch(/Do \*\*not\*\* propose `overview`/);
  });

  it("supplies existing pages as locked, do-not-duplicate context", () => {
    const prompt = buildCoveragePlanPrompt({
      targets: [target("src/a.ts", 1, "unmapped")],
      existingPages: [page("Request lifecycle", "flow")],
    });
    expect(prompt).toMatch(/DO NOT duplicate or modify/i);
    expect(prompt).toContain('"Request lifecycle" (flow)');
  });

  it("appends prior validation errors on a retry", () => {
    const prompt = buildCoveragePlanPrompt({
      targets: [target("src/a.ts", 1, "unmapped")],
      existingPages: [],
      validationErrors: ["pages.0.title: too long"],
    });
    expect(prompt).toContain("failed validation");
    expect(prompt).toContain("pages.0.title: too long");
  });
});
