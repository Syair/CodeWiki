import { describe, expect, it } from "vitest";
import { buildRoutingMap, type PageInput } from "./routing-map";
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
