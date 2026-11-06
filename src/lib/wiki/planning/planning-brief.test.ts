import { describe, expect, it } from "vitest";
import { buildRoutingMap, type PageInput } from "@/lib/wiki/store/routing-map";
import { buildPlanningBrief } from "./planning-brief";

const page = (id: string, over: Partial<PageInput> = {}): PageInput => ({
  id,
  slug: id.toLowerCase(),
  title: id,
  type: "flow",
  purpose: `Purpose ${id}`,
  parent: null,
  provenance: "outline",
  referencePaths: [],
  ...over,
});

describe("buildPlanningBrief", () => {
  it("orders structural and focused Pages before the remaining corpus", () => {
    const map = buildRoutingMap([
      page("OTHER"),
      page("AREA", { type: "overview", role: "area", referencePaths: ["src/a.ts"] }),
      page("FOCUSED", { parent: "AREA", referencePaths: ["src/a.ts"] }),
    ]);
    const brief = buildPlanningBrief({ map, focusFiles: ["src/a.ts"] });
    expect(brief.pages.map((p) => p.id)).toEqual(["AREA", "FOCUSED", "OTHER"]);
  });

  it("is deterministic and reports truncation under a small budget", () => {
    const map = buildRoutingMap(Array.from({ length: 20 }, (_, i) => page(`P${i}`)));
    const a = buildPlanningBrief({ map, charBudget: 300 });
    const b = buildPlanningBrief({ map, charBudget: 300 });
    expect(a).toEqual(b);
    expect(a.truncated).toBe(true);
    expect(a.text.length).toBeLessThanOrEqual(300);
  });
});

/**
 * COD-199 — the ancestor walk that keeps focused Pages intelligible runs over
 * whatever `parent:` pointers the corpus happens to hold. A self-parent used to
 * spin here forever, taking the whole Planning start with it.
 */
describe("buildPlanningBrief ancestor walk", () => {
  const focus = { focusFiles: ["src/a.ts"] };

  it("includes the whole valid ancestor chain of a focused Page", () => {
    const map = buildRoutingMap([
      page("TOP"),
      page("MID", { parent: "TOP" }),
      page("FOCUSED", { parent: "MID", referencePaths: ["src/a.ts"] }),
      page("UNRELATED"),
    ]);
    const brief = buildPlanningBrief({ map, ...focus, charBudget: 100_000 });
    // Focused block: the Page plus its ancestors, ahead of the rest.
    expect(brief.pages.slice(0, 3).map((p) => p.id)).toEqual(["FOCUSED", "MID", "TOP"]);
  });

  it("terminates on a self-parent", () => {
    const map = buildRoutingMap([
      page("LOOP", { parent: "LOOP", referencePaths: ["src/a.ts"] }),
    ]);
    expect(buildPlanningBrief({ map, ...focus }).pages.map((p) => p.id)).toEqual(["LOOP"]);
  });

  it("terminates on a multi-Page cycle", () => {
    const map = buildRoutingMap([
      page("A", { parent: "B", referencePaths: ["src/a.ts"] }),
      page("B", { parent: "C" }),
      page("C", { parent: "A" }),
    ]);
    const ids = buildPlanningBrief({ map, ...focus }).pages.map((p) => p.id);
    expect(new Set(ids)).toEqual(new Set(["A", "B", "C"]));
  });

  it("stops at a parent no Page answers to", () => {
    const map = buildRoutingMap([
      page("ORPHAN", { parent: "GHOST", referencePaths: ["src/a.ts"] }),
      page("OTHER"),
    ]);
    const brief = buildPlanningBrief({ map, ...focus, charBudget: 100_000 });
    expect(brief.pages[0].id).toBe("ORPHAN");
    expect(brief.pages.map((p) => p.id)).not.toContain("GHOST");
  });
});
