import { describe, it, expect } from "vitest";
import { buildRoutingMap, type PageInput } from "@/lib/wiki/page/routing-map";
import {
  proposeConsolidation,
  consolidationStatus,
  enrichProposal,
  pickParentByReferences,
} from "./consolidate";
import type { PageType } from "@/lib/wiki/page/schema";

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

  it("never proposes merging an Area, however far its files overlap (ADR-0030)", () => {
    // Two small Areas sharing five of six files: Jaccard 0.83, way over the bar.
    // Dissolving one destroys Area identity and folding a Page into one re-draws
    // jurisdiction — both are decided by Refresh Areas from a live partition,
    // not by reference overlap.
    const refs = Array.from({ length: 6 }, (_, i) => `src/${i}.ts`);
    const m = buildRoutingMap([
      { ...page("ID_A1", "area-one", "Area one", "overview", refs.slice(0, 5)), role: "area" },
      { ...page("ID_A2", "area-two", "Area two", "overview", refs.slice(0, 6)), role: "area" },
    ]);

    expect(proposeConsolidation(m).merges).toEqual([]);
  });

  it("still merges two content Pages that sit under Areas", () => {
    // The role rule is about the merged Pages, not about where they live.
    const m = buildRoutingMap([
      { ...page("ID_AREA", "hub", "Hub", "overview", ["a.ts", "b.ts", "c.ts"]), role: "area" },
      { ...page("ID_P1", "one", "One", "flow", ["a.ts", "b.ts"]), parent: "ID_AREA" },
      { ...page("ID_P2", "two", "Two", "module", ["a.ts", "b.ts", "c.ts"]), parent: "ID_AREA" },
    ]);

    const { merges } = proposeConsolidation(m);
    expect(merges).toHaveLength(1);
    expect(merges[0]).toMatchObject({ keep: "ID_P2", dissolve: "ID_P1" });
  });

  it("proposes re-parenting an orphan under the hub it's a subset of", () => {
    const { reparents } = proposeConsolidation(map);
    expect(reparents).toHaveLength(1);
    // D's refs ⊂ C (score 1.0) → a confident, pre-checked suggestion.
    expect(reparents[0]).toMatchObject({ page: "ID_D", newParent: "ID_C", confident: true });
  });

  it("surfaces a near-miss orphan as a ranked, non-confident suggestion", () => {
    // G shares 1 of its 2 refs with hub H (4 refs) → subset 0.5: under the 0.6
    // confident bar but over the 0.35 suggest floor, so it shows unchecked.
    const m = buildRoutingMap([
      page("ID_H", "hub", "Hub", "module", ["x/a.ts", "x/b.ts", "x/c.ts", "x/d.ts"]),
      page("ID_G", "orphan", "Orphan", "flow", ["x/a.ts", "y/z.ts"]),
    ]);
    const { reparents } = proposeConsolidation(m);
    expect(reparents).toHaveLength(1);
    expect(reparents[0]).toMatchObject({ page: "ID_G", newParent: "ID_H", confident: false });
    expect(reparents[0].score).toBeCloseTo(0.5);
  });

  it("hides orphans whose best match is below the suggest floor", () => {
    // G shares 1 of 4 refs with H → subset 0.25, under the 0.35 floor.
    const m = buildRoutingMap([
      page("ID_H", "hub", "Hub", "module", ["x/a.ts", "x/b.ts", "x/c.ts", "x/d.ts"]),
      page("ID_G", "orphan", "Orphan", "flow", ["x/a.ts", "y/z.ts", "y/w.ts", "y/v.ts"]),
    ]);
    expect(proposeConsolidation(m).reparents).toHaveLength(0);
  });

  it("proposes moving a mis-filed content page when another parent fits materially better", () => {
    const m = buildRoutingMap([
      {
        ...page("ID_OLD", "old-area", "Old Area", "overview", ["shared.ts", "legacy.ts"]),
        role: "area",
      },
      {
        ...page("ID_NEW", "new-area", "New Area", "overview", ["shared.ts", "feature.ts", "new.ts"]),
        role: "area",
      },
      {
        ...page("ID_PAGE", "mis-filed", "Mis-filed page", "flow", ["shared.ts", "feature.ts"]),
        parent: "ID_OLD",
      },
    ]);

    const { reparents } = proposeConsolidation(m, { mergeThreshold: 1.1 });

    expect(reparents).toHaveLength(1);
    expect(reparents[0]).toMatchObject({
      page: "ID_PAGE",
      currentParent: "ID_OLD",
      newParent: "ID_NEW",
      currentScore: 0.5,
      score: 1,
      improvement: 0.5,
      confident: true,
    });
  });

  it("does not move an existing child for a small parent-fit improvement", () => {
    const refs = Array.from({ length: 10 }, (_, i) => `src/${i}.ts`);
    const m = buildRoutingMap([
      {
        ...page("ID_OLD", "old-area", "Old Area", "overview", refs.slice(0, 5)),
        role: "area",
      },
      {
        ...page("ID_NEW", "new-area", "New Area", "overview", refs.slice(0, 6)),
        role: "area",
      },
      {
        ...page("ID_PAGE", "stable-page", "Stable page", "flow", refs),
        parent: "ID_OLD",
      },
    ]);

    expect(proposeConsolidation(m, { mergeThreshold: 1.1 }).reparents).toHaveLength(0);
  });

  it("descends a direct Category child under a same-shelf subset match (ADR-0050)", () => {
    // The Category is reference-less, so the child's current-parent score is 0
    // and any in-shelf match over the floor proposes a descent.
    const m = buildRoutingMap([
      {
        ...page("ID_CAT", "category", "Category", "overview", []),
        role: "category",
      },
      {
        ...page("ID_HUB", "hub", "Hub", "overview", ["feature.ts"]),
        role: "area",
        parent: "ID_CAT",
      },
      {
        ...page("ID_PAGE", "categorized-page", "Categorized page", "flow", ["feature.ts"]),
        parent: "ID_CAT",
      },
    ]);

    const { reparents } = proposeConsolidation(m, { mergeThreshold: 1.1 });
    expect(reparents).toHaveLength(1);
    expect(reparents[0]).toMatchObject({
      page: "ID_PAGE",
      currentParent: "ID_CAT",
      newParent: "ID_HUB",
      currentScore: 0,
      confident: true,
    });
  });

  it("never moves a Category child to a target outside its own shelf", () => {
    // Cross-shelf placement is category rebalance's semantic call, not the
    // reference heuristic's — the perfect match under the other shelf is skipped.
    const m = buildRoutingMap([
      {
        ...page("ID_CAT1", "shelf-one", "Shelf one", "overview", []),
        role: "category",
      },
      {
        ...page("ID_CAT2", "shelf-two", "Shelf two", "overview", []),
        role: "category",
      },
      {
        ...page("ID_HUB", "hub", "Hub", "overview", ["feature.ts"]),
        role: "area",
        parent: "ID_CAT2",
      },
      {
        ...page("ID_PAGE", "categorized-page", "Categorized page", "flow", ["feature.ts"]),
        parent: "ID_CAT1",
      },
    ]);

    expect(proposeConsolidation(m, { mergeThreshold: 1.1 }).reparents).toHaveLength(0);
  });

  it("breaks a score tie toward the Area hub, not the smaller id", () => {
    // Both candidates fully contain the orphan's refs (score 1.0). The twin
    // content page has the smaller id AND the higher precision, but an Area
    // exists to parent the content in its footprint — the hub wins the tie.
    const m = buildRoutingMap([
      { ...page("ID_AA", "twin", "Twin content page", "module", ["a.ts"]) },
      {
        ...page("ID_ZZ", "hub-area", "Hub area", "overview", ["a.ts", "b.ts"]),
        role: "area",
      },
      page("ID_PAGE", "orphan", "Orphan", "flow", ["a.ts"]),
    ]);
    const { reparents } = proposeConsolidation(m, { mergeThreshold: 1.1 });
    const move = reparents.find((r) => r.page === "ID_PAGE");
    expect(move).toMatchObject({ newParent: "ID_ZZ", score: 1 });
  });

  it("keeps same-role score ties on the deterministic id break", () => {
    // Two content candidates both fully contain the orphan (score 1.0).
    // Count-based signals point both ways in real wikis, so no semantic claim
    // is made between same-role candidates — the smaller id wins, and the
    // judge/review gate carry the semantic call.
    const m = buildRoutingMap([
      page("ID_AA", "sprawl", "Sprawling page", "module", ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"]),
      page("ID_ZZ", "tight", "Tight page", "module", ["a.ts", "b.ts"]),
      page("ID_PAGE", "orphan", "Orphan", "flow", ["a.ts"]),
    ]);
    const { reparents } = proposeConsolidation(m, { mergeThreshold: 1.1 });
    const move = reparents.find((r) => r.page === "ID_PAGE");
    expect(move).toMatchObject({ newParent: "ID_AA", score: 1 });
  });

  it("does not descend a Category child under an unshelved root", () => {
    // A freshly-born Area sits at root until the next categorization pass
    // (ADR-0032); until it is shelved it is outside every shelf's subtree.
    const m = buildRoutingMap([
      {
        ...page("ID_CAT", "category", "Category", "overview", []),
        role: "category",
      },
      {
        ...page("ID_HUB", "hub", "Hub", "overview", ["feature.ts"]),
        role: "area",
      },
      {
        ...page("ID_PAGE", "categorized-page", "Categorized page", "flow", ["feature.ts"]),
        parent: "ID_CAT",
      },
    ]);

    expect(proposeConsolidation(m, { mergeThreshold: 1.1 }).reparents).toHaveLength(0);
  });

  it("never re-parents an orphan under its own descendant (single-op cycle)", () => {
    // Root P owns child D. D's refs are a superset of P's, so P's best subset-
    // match is D — but D sits below P, so P→D would close a cycle. The edge
    // must be dropped, not proposed (else applyReparent's guard fails the op).
    const m = buildRoutingMap([
      page("ID_P", "p", "P", "module", ["p/a.ts"]),
      { ...page("ID_D", "d", "D", "flow", ["p/a.ts", "p/b.ts"]), parent: "ID_P" },
    ]);
    expect(proposeConsolidation(m).reparents).toHaveLength(0);
  });

  it("breaks a mutual re-parent between two orphans (keeps the stronger edge)", () => {
    // Two roots that each best-match the other would yield P1→P2 and P2→P1 —
    // a cycle when applied in sequence. Only the first (by rank) survives.
    const m = buildRoutingMap([
      page("ID_P1", "p1", "P1", "flow", ["a.ts", "b.ts"]),
      page("ID_P2", "p2", "P2", "flow", ["a.ts", "c.ts"]),
    ]);
    const { reparents } = proposeConsolidation(m, {
      mergeThreshold: 1.1, // disable merges so the mutual subset stays a re-parent
      suggestThreshold: 0.5,
    });
    expect(reparents).toHaveLength(1);
    expect(reparents[0]).toMatchObject({ page: "ID_P1", newParent: "ID_P2" });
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
    const prop = proposeConsolidation(map, {
      mergeThreshold: 1.1,
      reparentThreshold: 1.1,
      suggestThreshold: 1.1,
    });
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
      url: "/wiki/drift-today-vs-planned--ID_F",
    });
    expect(enriched.merges[0].dissolve.id).toBe("ID_E");
    expect(enriched.reparents[0].page.id).toBe("ID_D");
    expect(enriched.reparents[0].currentParent).toBeNull();
    expect(enriched.reparents[0].newParent).toMatchObject({ id: "ID_C", slug: "wiki-layer" });
  });

  it("carries page purposes so review rows can show what a parent is", () => {
    const enriched = enrichProposal(proposeConsolidation(map), map);
    // Purposes derive from the routing map entry; the exact wording is the
    // map's business — the contract here is that the field is present and
    // non-empty on every ref.
    expect(enriched.reparents[0].newParent.purpose).toBeTruthy();
    expect(enriched.merges[0].keep.purpose).toBeTruthy();
  });

  it("marks the Category-shelf transition on a cross-shelf re-parent", () => {
    // Hand-built proposal: the detector never crosses shelves for direct
    // Category children (ADR-0050), but nested pages can move cross-shelf and
    // the review UI must surface that as a shelf transition.
    const m = buildRoutingMap([
      { ...page("ID_CAT1", "shelf-one", "Shelf one", "overview", []), role: "category" },
      { ...page("ID_CAT2", "shelf-two", "Shelf two", "overview", []), role: "category" },
      {
        ...page("ID_A", "area-one", "Area one", "overview", ["a.ts"]),
        role: "area",
        parent: "ID_CAT1",
      },
      {
        ...page("ID_B", "area-two", "Area two", "overview", ["b.ts"]),
        role: "area",
        parent: "ID_CAT2",
      },
      { ...page("ID_PAGE", "nested", "Nested page", "flow", ["b.ts"]), parent: "ID_A" },
    ]);
    const enriched = enrichProposal(
      {
        merges: [],
        reparents: [
          {
            page: "ID_PAGE",
            currentParent: "ID_A",
            newParent: "ID_B",
            currentScore: 0,
            score: 1,
            improvement: 1,
            confident: true,
          },
        ],
      },
      m,
    );
    expect(enriched.reparents[0].currentCategory).toMatchObject({ id: "ID_CAT1" });
    expect(enriched.reparents[0].newCategory).toMatchObject({ id: "ID_CAT2" });
    expect(enriched.reparents[0].categoryChanged).toBe(true);
  });

  it("reports no transition for a within-shelf descent", () => {
    const m = buildRoutingMap([
      { ...page("ID_CAT", "shelf", "Shelf", "overview", []), role: "category" },
      {
        ...page("ID_HUB", "hub", "Hub", "overview", ["a.ts"]),
        role: "area",
        parent: "ID_CAT",
      },
      { ...page("ID_PAGE", "child", "Child", "flow", ["a.ts"]), parent: "ID_CAT" },
    ]);
    const enriched = enrichProposal(proposeConsolidation(m, { mergeThreshold: 1.1 }), m);
    expect(enriched.reparents).toHaveLength(1);
    expect(enriched.reparents[0].categoryChanged).toBe(false);
    expect(enriched.reparents[0].currentCategory).toMatchObject({ id: "ID_CAT" });
    expect(enriched.reparents[0].newCategory).toMatchObject({ id: "ID_CAT" });
  });

  it("marks a merge that folds content across shelves", () => {
    const m = buildRoutingMap([
      { ...page("ID_CAT1", "shelf-one", "Shelf one", "overview", []), role: "category" },
      { ...page("ID_CAT2", "shelf-two", "Shelf two", "overview", []), role: "category" },
      {
        ...page("ID_KEEP", "keep", "Keep", "module", ["x.ts", "y.ts", "z.ts"]),
        parent: "ID_CAT1",
      },
      { ...page("ID_GONE", "gone", "Gone", "module", ["x.ts", "y.ts"]), parent: "ID_CAT2" },
    ]);
    const enriched = enrichProposal(proposeConsolidation(m), m);
    expect(enriched.merges).toHaveLength(1);
    expect(enriched.merges[0].crossCategory).toBe(true);
    expect(enriched.merges[0].dissolveCategory).toMatchObject({ id: "ID_CAT2" });
    expect(enriched.merges[0].keepCategory).toMatchObject({ id: "ID_CAT1" });
  });
});

describe("pickParentByReferences", () => {
  it("files a new page under the existing page its citations are a subset of", () => {
    // Refs ⊂ C's references → C is the parent.
    const hit = pickParentByReferences(map, ["wiki/a.ts", "wiki/b.ts"]);
    expect(hit).toMatchObject({ parent: "ID_C" });
    expect(hit!.score).toBe(1);
  });

  it("returns null when nothing clears the subset threshold (stays a root)", () => {
    expect(pickParentByReferences(map, ["unrelated/x.ts", "unrelated/y.ts"])).toBeNull();
  });

  it("returns null for a page that cites no code", () => {
    expect(pickParentByReferences(map, [])).toBeNull();
  });

  it("never files a page under itself (excludeId)", () => {
    // C's own refs are trivially a subset of C; excluding it picks no one else.
    const refs = ["wiki/a.ts", "wiki/b.ts", "wiki/c.ts", "wiki/d.ts"];
    expect(pickParentByReferences(map, refs, { excludeId: "ID_C" })).toBeNull();
  });

  it("honors a custom threshold", () => {
    // Half of these two refs are in C → score 0.5, below the default 0.6.
    expect(pickParentByReferences(map, ["wiki/a.ts", "other/z.ts"])).toBeNull();
    expect(
      pickParentByReferences(map, ["wiki/a.ts", "other/z.ts"], { threshold: 0.5 }),
    ).toMatchObject({ parent: "ID_C" });
  });

  it("auto-filing breaks score ties toward the Area hub too", () => {
    // Same comparator as the consolidation scan: on a tie, the Area beats a
    // content page with a smaller id, so a fresh ad-hoc page lands on its hub.
    const m = buildRoutingMap([
      page("ID_AA", "twin", "Twin content page", "module", ["a.ts"]),
      {
        ...page("ID_ZZ", "hub-area", "Hub area", "overview", ["a.ts", "b.ts"]),
        role: "area",
      },
    ]);
    expect(pickParentByReferences(m, ["a.ts"])).toMatchObject({ parent: "ID_ZZ", score: 1 });
  });
});
