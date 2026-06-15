import { describe, it, expect } from "vitest";
import { buildRoutingMap, type PageInput } from "./routing-map";
import { proposeConsolidation, consolidationStatus, enrichProposal } from "./consolidate";
import type { PageType } from "./schema";

const page = (
  id: string,
  slug: string,
  title: string,
  type: PageType,
  referencePaths: string[],
): PageInput => ({ id, slug, title, type, parent: null, provenance: "outline", referencePaths });

// C is a hub; D is an orphan that's a subset of C (re-parent, not merge).
// E and F overlap heavily (merge); F is more comprehensive so it survives.
const map = buildRoutingMap([
  page("ID_C", "wiki-layer", "Wiki Layer", "module", [
    "wiki/a.ts",
    "wiki/b.ts",
    "wiki/c.ts",
    "wiki/d.ts",
  ]),
  page("ID_D", "mdx-to-page", "From mdx to page", "flow", ["wiki/a.ts"]),
  page("ID_E", "drift-module", "Drift module", "module", [
    "drift/check.ts",
    "drift/treesitter.ts",
  ]),
  page("ID_F", "drift-planned", "Drift today vs planned", "flow", [
    "drift/check.ts",
    "drift/treesitter.ts",
    "drift/capture.ts",
  ]),
]);

describe("proposeConsolidation", () => {
  it("proposes a merge for high-overlap pages, keeping the comprehensive one", () => {
    const { merges } = proposeConsolidation(map);
    expect(merges).toHaveLength(1);
    expect(merges[0].keep).toBe("ID_F"); // 3 refs ⊃ E's 2
    expect(merges[0].dissolve).toBe("ID_E");
    expect(merges[0].sharedRefs).toEqual(["drift/check.ts", "drift/treesitter.ts"]);
    expect(merges[0].score).toBeGreaterThanOrEqual(0.5);
  });

  it("proposes re-parenting an orphan under the hub it's a subset of", () => {
    const { reparents } = proposeConsolidation(map);
    expect(reparents).toHaveLength(1);
    expect(reparents[0]).toMatchObject({ page: "ID_D", newParent: "ID_C" });
  });

  it("does not put a merged page into a re-parent (op sets never conflict)", () => {
    const { merges, reparents } = proposeConsolidation(map);
    const consumed = new Set(merges.flatMap((m) => [m.keep, m.dissolve]));
    for (const r of reparents) {
      expect(consumed.has(r.page)).toBe(false);
      expect(consumed.has(r.newParent)).toBe(false);
    }
  });

  it("proposes nothing when thresholds are unreachable", () => {
    const prop = proposeConsolidation(map, { mergeThreshold: 1.1, reparentThreshold: 1.1 });
    expect(prop.merges).toHaveLength(0);
    expect(prop.reparents).toHaveLength(0);
  });

  it("never proposes merging/re-parenting pages with no references", () => {
    const sparse = buildRoutingMap([
      page("ID_X", "x", "X", "flow", []),
      page("ID_Y", "y", "Y", "flow", []),
    ]);
    const prop = proposeConsolidation(sparse);
    expect(prop.merges).toHaveLength(0);
    expect(prop.reparents).toHaveLength(0);
  });
});

describe("consolidationStatus", () => {
  // `map` has 4 pages (C, D, E, F)
  it("is not due at/below the baseline, due once enough piles up", () => {
    expect(consolidationStatus(map, 4).due).toBe(false); // since = 0
    expect(consolidationStatus(map, 0, 4).due).toBe(true); // since = 4 ≥ 4
  });

  it("treats a missing baseline as 0 (first run is due → migration)", () => {
    expect(consolidationStatus(map, null, 4)).toMatchObject({
      due: true,
      sinceCount: 4,
      currentCount: 4,
      baseline: null,
    });
  });

  it("reports the accumulation since the baseline", () => {
    expect(consolidationStatus(map, 2, 1)).toMatchObject({
      sinceCount: 2,
      currentCount: 4,
      baseline: 2,
    });
  });
});

describe("enrichProposal", () => {
  it("resolves candidate ids to page refs for the review UI", () => {
    const enriched = enrichProposal(proposeConsolidation(map), map);
    expect(enriched.merges[0].keep).toMatchObject({
      id: "ID_F",
      slug: "drift-planned",
      url: "/wiki/drift-planned",
    });
    expect(enriched.merges[0].dissolve.id).toBe("ID_E");
    expect(enriched.reparents[0].page.id).toBe("ID_D");
    expect(enriched.reparents[0].newParent).toMatchObject({ id: "ID_C", slug: "wiki-layer" });
  });
});
