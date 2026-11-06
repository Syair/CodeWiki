import { describe, it, expect } from "vitest";
import { buildRoutingMap, type PageInput } from "@/lib/wiki/store/routing-map";
import {
  relatedPages,
  overlapEdges,
  linkedPairsFromEdges,
} from "./relevance";

/** The file path of a `path#symbol` / `path#Lx-y` unit (else the unit itself). */
function pathOf(unit: string): string {
  const i = unit.lastIndexOf("#");
  return i === -1 ? unit : unit.slice(0, i);
}

/**
 * Minimal PageInput built from citation units (ADR-0019). `referencePaths`
 * (which feeds `byFile`) is derived from every unit's path, mirroring the disk
 * builder.
 */
function p(
  id: string,
  units: { symbols?: string[]; files?: string[]; lines?: string[] },
): PageInput {
  const symbols = units.symbols ?? [];
  const files = units.files ?? [];
  const lines = units.lines ?? [];
  const referencePaths = [
    ...new Set([...symbols.map(pathOf), ...files, ...lines.map(pathOf)]),
  ];
  return {
    id,
    slug: id.toLowerCase(),
    title: id,
    type: "flow",
    parent: null,
    provenance: "outline",
    referencePaths,
    units: { symbols, files, lines },
  };
}

describe("relatedPages — symbol-level (ADR-0019)", () => {
  it("does NOT relate two pages citing different symbols of the same file", () => {
    // The headline false-positive: same big file, different symbols.
    const map = buildRoutingMap([
      p("A", { symbols: ["big.ts#funcX"] }),
      p("B", { symbols: ["big.ts#funcY"] }),
    ]);
    expect(relatedPages(map, "A", { minScore: 0 })).toEqual([]);
  });

  it("relates pages citing the SAME symbol", () => {
    const map = buildRoutingMap([
      p("A", { symbols: ["auth.ts#login"] }),
      p("B", { symbols: ["auth.ts#login"] }),
    ]);
    const out = relatedPages(map, "A", { minScore: 0 });
    expect(out.map((r) => r.pageId)).toEqual(["B"]);
    expect(out[0].sharedUnits).toEqual(["auth.ts#login"]);
  });

  it("hierarchical: a whole-file citation subsumes that file's symbols", () => {
    // A cites the whole file; B and C cite different symbols of it.
    const map = buildRoutingMap([
      p("A", { files: ["big.ts"] }),
      p("B", { symbols: ["big.ts#funcX"] }),
      p("C", { symbols: ["big.ts#funcY"] }),
    ]);
    // A (whole file) overlaps both B and C...
    expect(relatedPages(map, "A", { minScore: 0 }).map((r) => r.pageId).sort()).toEqual([
      "B",
      "C",
    ]);
    // ...but B and C (different symbols) still do not overlap each other.
    expect(relatedPages(map, "B", { minScore: 0 }).map((r) => r.pageId)).toEqual(["A"]);
  });

  it("ranks a rare shared symbol above a hub shared symbol", () => {
    const map = buildRoutingMap([
      p("A", { symbols: ["hub.ts#h", "rare.ts#r"] }),
      p("B", { symbols: ["hub.ts#h", "rare.ts#r"] }),
      p("C", { symbols: ["hub.ts#h", "other.ts#o"] }),
      p("D", { symbols: ["hub.ts#h"] }),
    ]);
    const out = relatedPages(map, "A", { minScore: 0 });
    expect(out[0].pageId).toBe("B");
    expect(out[0].sharedUnits).toContain("rare.ts#r");
    const b = out.find((r) => r.pageId === "B")!;
    const c = out.find((r) => r.pageId === "C");
    if (c) expect(b.overlapScore).toBeGreaterThan(c.overlapScore);
  });

  it("uses effective degree: whole-file citers down-weight a symbol's rarity", () => {
    // F.ts#s is shared by A,B, but F.ts is also whole-cited by C,D,E → its
    // effective degree is 5, so it should weigh less than the truly-rare r.ts#r.
    const map = buildRoutingMap([
      p("A", { symbols: ["F.ts#s", "r.ts#r"] }),
      p("B", { symbols: ["F.ts#s"] }),
      p("X", { symbols: ["r.ts#r"] }),
      p("C", { files: ["F.ts"] }),
      p("D", { files: ["F.ts"] }),
      p("E", { files: ["F.ts"] }),
    ]);
    const out = relatedPages(map, "A", { minScore: 0 });
    // X (shares the rare symbol) outranks B (shares the now-common symbol).
    expect(out[0].pageId).toBe("X");
    const b = out.find((r) => r.pageId === "B")!;
    const x = out.find((r) => r.pageId === "X")!;
    expect(x.overlapScore).toBeGreaterThan(b.overlapScore);
  });

  it("treats units above the hub cap as noise (excluded from overlap)", () => {
    const map = buildRoutingMap([
      p("A", { symbols: ["shared.ts#s"] }),
      p("B", { symbols: ["shared.ts#s"] }),
      p("C", { symbols: ["shared.ts#s"] }),
    ]);
    // shared.ts#s has degree 3 → a cap of 2 makes it a hub → no overlap.
    expect(relatedPages(map, "A", { hubFileCap: 2, minScore: 0 })).toEqual([]);
    expect(relatedPages(map, "A", { hubFileCap: 10, minScore: 0 }).length).toBe(2);
  });

  it("cosine-normalizes: a focused pair outranks a broad page sharing the same symbol", () => {
    const broad = Array.from({ length: 8 }, (_, i) => `x${i}.ts#x`);
    const map = buildRoutingMap([
      p("A", { symbols: ["rare.ts#r"] }),
      p("B", { symbols: ["rare.ts#r"] }),
      p("C", { symbols: ["rare.ts#r", ...broad] }),
    ]);
    const out = relatedPages(map, "A", { minScore: 0 });
    const b = out.find((r) => r.pageId === "B")!;
    const c = out.find((r) => r.pageId === "C")!;
    expect(b.overlapScore).toBeGreaterThan(c.overlapScore);
  });

  it("applies the link bonus to the blended score and sets linked", () => {
    const map = buildRoutingMap([
      p("A", { symbols: ["rare.ts#r"] }),
      p("B", { symbols: ["rare.ts#r"] }),
    ]);
    // Linked in the other direction: a cross-link joins the pair either way.
    const linkedPairs = linkedPairsFromEdges([{ source: "B", target: "A" }]);
    const [rel] = relatedPages(map, "A", { minScore: 0, linkedPairs, linkBonus: 0.25 });
    expect(rel.linked).toBe(true);
    expect(rel.score).toBeCloseTo(rel.overlapScore + 0.25);
    const [byDefault] = relatedPages(map, "A", { minScore: 0, linkedPairs });
    expect(byDefault.score).toBeGreaterThan(byDefault.overlapScore);
  });

  it("matches line units, and a whole-file citation subsumes them", () => {
    const map = buildRoutingMap([
      p("A", { files: ["cfg.ts"] }),
      p("B", { lines: ["cfg.ts#L1-9"] }),
    ]);
    const out = relatedPages(map, "A", { minScore: 0 });
    expect(out.map((r) => r.pageId)).toEqual(["B"]);
    expect(out[0].sharedUnits).toEqual(["cfg.ts#L1-9"]);
  });

  it("returns nothing for an unknown page or a page with no shared units", () => {
    const map = buildRoutingMap([
      p("A", { symbols: ["solo.ts#s"] }),
      p("B", { symbols: ["other.ts#o"] }),
    ]);
    expect(relatedPages(map, "ZZZ")).toEqual([]);
    expect(relatedPages(map, "A")).toEqual([]);
  });
});

describe("overlapEdges — symbol-level", () => {
  it("emits one undirected edge per overlapping, unlinked pair, with shared units", () => {
    const map = buildRoutingMap([
      p("A", { symbols: ["rare.ts#r"] }),
      p("B", { symbols: ["rare.ts#r"] }),
      p("C", { symbols: ["solo.ts#s"] }),
    ]);
    const edges = overlapEdges(map, { minScore: 0 });
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({ source: "A", target: "B", sharedUnits: ["rare.ts#r"] });
  });

  it("does not draw an edge for different symbols of the same file", () => {
    const map = buildRoutingMap([
      p("A", { symbols: ["big.ts#x"] }),
      p("B", { symbols: ["big.ts#y"] }),
    ]);
    expect(overlapEdges(map, { minScore: 0 })).toEqual([]);
  });

  it("excludes pairs already joined by a cross-link", () => {
    const map = buildRoutingMap([
      p("A", { symbols: ["rare.ts#r"] }),
      p("B", { symbols: ["rare.ts#r"] }),
    ]);
    const linkedPairs = linkedPairsFromEdges([{ source: "A", target: "B" }]);
    expect(overlapEdges(map, { minScore: 0, linkedPairs })).toEqual([]);
  });

  it("de-duplicates the symmetric pair into a single edge", () => {
    const map = buildRoutingMap([
      p("A", { symbols: ["r1.ts#a", "r2.ts#b"] }),
      p("B", { symbols: ["r1.ts#a", "r2.ts#b"] }),
    ]);
    expect(overlapEdges(map, { minScore: 0 })).toHaveLength(1);
  });
});
