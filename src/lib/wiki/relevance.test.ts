import { describe, it, expect } from "vitest";
import { buildRoutingMap, type PageInput } from "./routing-map";
import {
  relatedPages,
  overlapEdges,
  pairKey,
  DEFAULT_LINK_BONUS,
} from "./relevance";

/** Minimal PageInput; only id/slug/refs matter for relevance. */
function p(id: string, refs: string[]): PageInput {
  return {
    id,
    slug: id.toLowerCase(),
    title: id,
    type: "flow",
    parent: null,
    provenance: "outline",
    referencePaths: refs,
  };
}

describe("relatedPages", () => {
  it("ranks a rare shared file above a hub shared file", () => {
    // HUB is cited by everyone; RARE only by A and B. A↔B should beat A↔C.
    const map = buildRoutingMap([
      p("A", ["hub.ts", "rare.ts"]),
      p("B", ["hub.ts", "rare.ts"]),
      p("C", ["hub.ts", "other.ts"]),
      p("D", ["hub.ts"]),
    ]);
    const out = relatedPages(map, "A", { minScore: 0 });
    expect(out[0].pageId).toBe("B");
    expect(out[0].sharedFiles).toContain("rare.ts");
    // B (shares the rare file) outscores C (shares only the hub file).
    const b = out.find((r) => r.pageId === "B")!;
    const c = out.find((r) => r.pageId === "C");
    if (c) expect(b.overlapScore).toBeGreaterThan(c.overlapScore);
  });

  it("treats files above the hub cap as noise (excluded from overlap)", () => {
    // shared.ts cited by 3 pages; with hubFileCap 2 it's a hub → A has no overlap.
    const map = buildRoutingMap([
      p("A", ["shared.ts"]),
      p("B", ["shared.ts"]),
      p("C", ["shared.ts"]),
    ]);
    expect(relatedPages(map, "A", { hubFileCap: 2, minScore: 0 })).toEqual([]);
    // Raise the cap and the overlap reappears.
    expect(relatedPages(map, "A", { hubFileCap: 10, minScore: 0 }).length).toBe(2);
  });

  it("cosine-normalizes: a focused pair outranks a broad page sharing the same file", () => {
    // A & B each cite only rare.ts (focused). C cites rare.ts plus 8 others (broad).
    const map = buildRoutingMap([
      p("A", ["rare.ts"]),
      p("B", ["rare.ts"]),
      p("C", ["rare.ts", "x1.ts", "x2.ts", "x3.ts", "x4.ts", "x5.ts", "x6.ts", "x7.ts", "x8.ts"]),
    ]);
    const out = relatedPages(map, "A", { minScore: 0 });
    const b = out.find((r) => r.pageId === "B")!;
    const c = out.find((r) => r.pageId === "C")!;
    expect(b.overlapScore).toBeGreaterThan(c.overlapScore);
  });

  it("applies the link bonus to the blended score and sets linked", () => {
    const map = buildRoutingMap([p("A", ["rare.ts"]), p("B", ["rare.ts"])]);
    const linkedPairs = new Set([pairKey("A", "B")]);
    const [rel] = relatedPages(map, "A", { minScore: 0, linkedPairs });
    expect(rel.linked).toBe(true);
    expect(rel.score).toBeCloseTo(rel.overlapScore + DEFAULT_LINK_BONUS);
  });

  it("returns nothing for an unknown page or a page with no shared files", () => {
    const map = buildRoutingMap([p("A", ["solo.ts"]), p("B", ["other.ts"])]);
    expect(relatedPages(map, "ZZZ")).toEqual([]);
    expect(relatedPages(map, "A")).toEqual([]);
  });
});

describe("overlapEdges", () => {
  it("emits one undirected edge per overlapping, unlinked pair", () => {
    const map = buildRoutingMap([
      p("A", ["rare.ts"]),
      p("B", ["rare.ts"]),
      p("C", ["solo.ts"]),
    ]);
    const edges = overlapEdges(map, { minScore: 0 });
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({ source: "A", target: "B", sharedFiles: ["rare.ts"] });
  });

  it("excludes pairs already joined by a cross-link", () => {
    const map = buildRoutingMap([p("A", ["rare.ts"]), p("B", ["rare.ts"])]);
    const linkedPairs = new Set([pairKey("A", "B")]);
    expect(overlapEdges(map, { minScore: 0, linkedPairs })).toEqual([]);
  });

  it("de-duplicates the symmetric pair into a single edge", () => {
    // A and B mutually each-other's top overlap; must not appear twice.
    const map = buildRoutingMap([
      p("A", ["r1.ts", "r2.ts"]),
      p("B", ["r1.ts", "r2.ts"]),
    ]);
    const edges = overlapEdges(map, { minScore: 0 });
    expect(edges).toHaveLength(1);
  });
});
