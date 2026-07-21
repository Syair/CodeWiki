import { describe, it, expect } from "vitest";
import {
  buildPlanningSlices,
  selectPlanningSlices,
  progressByArea,
  type PlanningSlice,
} from "./planning-slices";
import type { CoverageGap, AreaCoverage } from "./coverage";
import type { ImportEdge } from "./code-graph/imports";
import type { RoutingMap } from "./routing-map";

/* ------------------------------------------------------------------------ */
/* Fixture helpers                                                           */
/* ------------------------------------------------------------------------ */

const stub = (id: string) => ({ id, slug: id, title: id.toUpperCase(), url: `/${id}` });

const gap = (
  path: string,
  degree: number,
  areaId: string | null,
  tier: "unmapped" | "mapped" = "mapped",
): CoverageGap => ({ path, tier, degree, area: areaId ? stub(areaId) : null });

const edge = (from: string, to: string, weight = 1): ImportEdge => ({ from, to, weight });

/** A routing map with one overview per area (claiming `areaFiles[areaId]`) plus
 *  any extra non-overview pages (id → cited files) for the reverse index. */
function routingMap(
  areaFiles: Record<string, string[]>,
  docPages: Record<string, string[]> = {},
): RoutingMap {
  const pages = [
    ...Object.entries(areaFiles).map(([id, refs]) => ({
      id,
      slug: id,
      path: `${id}.mdx`,
      url: `/${id}`,
      title: id.toUpperCase(),
      type: "overview" as const,
      purpose: `Purpose ${id}`,
      parent: null,
      provenance: null,
      references: refs,
      symbols: [],
      files: refs,
      lines: [],
      capabilities: [],
    })),
    ...Object.entries(docPages).map(([id, refs]) => ({
      id,
      slug: id,
      path: `${id}.mdx`,
      url: `/${id}`,
      title: id.toUpperCase(),
      type: "module" as const,
      purpose: `Purpose ${id}`,
      parent: null,
      provenance: null,
      references: refs,
      symbols: [],
      files: refs,
      lines: [],
      capabilities: [],
    })),
  ];
  const byFile: Record<string, string[]> = {};
  for (const p of pages) for (const f of p.references) (byFile[f] ??= []).push(p.id);
  return { version: 1 as never, pages, byFile, bySymbol: {} };
}

const areaCov = (id: string, documented: number, total: number): AreaCoverage => ({
  overview: stub(id),
  documented,
  mapped: total - documented,
  total,
});

const byId = (slices: PlanningSlice[]) => new Map(slices.map((s) => [s.id, s]));

/* ------------------------------------------------------------------------ */
/* buildPlanningSlices                                                       */
/* ------------------------------------------------------------------------ */

describe("buildPlanningSlices", () => {
  it("builds one Area slice per gap-bearing Area, seeds = the Area's gaps", () => {
    const gaps = [gap("a/1.ts", 5, "areaA"), gap("a/2.ts", 3, "areaA"), gap("b/1.ts", 4, "areaB")];
    const map = routingMap({ areaA: ["a/1.ts", "a/2.ts"], areaB: ["b/1.ts"] });
    const slices = buildPlanningSlices({ gaps, edges: [], areas: [], map });

    const m = byId(slices);
    expect(m.get("area:areaA")!.seedGaps.sort()).toEqual(["a/1.ts", "a/2.ts"]);
    expect(m.get("area:areaB")!.seedGaps).toEqual(["b/1.ts"]);
    expect(m.get("area:areaA")!.kind).toBe("area");
    expect(m.get("area:areaA")!.priority.uniqueGaps).toBe(2);
    expect(m.get("area:areaA")!.priority.degree).toBe(5); // max seed degree
    expect(m.get("area:areaA")!.areaContext?.map((page) => page.id)).toEqual(["areaA"]);
  });

  it("keeps the scout brief local to selected Areas and nearby Pages", () => {
    const gaps = [gap("a/1.ts", 5, "areaA")];
    const map = routingMap(
      { areaA: ["a/1.ts"], unrelatedArea: ["z/1.ts"] },
      { nearby: ["a/1.ts"], unrelated: ["z/1.ts"] },
    );
    const [slice] = buildPlanningSlices({ gaps, edges: [], areas: [], map });
    const brief = JSON.parse(slice.planningBrief ?? "{}") as { pages: Array<{ id: string }> };

    expect(brief.pages.map((page) => page.id)).toEqual(["areaA", "nearby"]);
    expect(slice.planningBrief).not.toContain("unrelatedArea");
    expect(slice.planningBrief).not.toContain("unrelated");
  });

  it("puts one-hop neighbours (incl. documented connectors) in contextFiles, not seedGaps", () => {
    const gaps = [gap("a/svc.ts", 5, "areaA")];
    // svc imports a documented connector (conn.ts) and is imported by a/ui.ts.
    const edges = [edge("a/svc.ts", "shared/conn.ts"), edge("a/ui.ts", "a/svc.ts")];
    const map = routingMap(
      { areaA: ["a/svc.ts", "a/ui.ts"] },
      { "doc-conn": ["shared/conn.ts"] }, // conn is Documented elsewhere
    );
    const [slice] = buildPlanningSlices({ gaps, edges, areas: [], map });

    expect(slice.seedGaps).toEqual(["a/svc.ts"]);
    expect(slice.contextFiles).toContain("shared/conn.ts"); // connector as context
    expect(slice.contextFiles).toContain("a/ui.ts");
    expect(slice.priority.uniqueGaps).toBe(1); // connector is NOT a target gap
    expect(slice.edges.length).toBe(2); // both edges are among supplied files
  });

  it("mints a Boundary slice per Area pair joined by a cross-Area import edge touching a gap", () => {
    const gaps = [gap("a/route.ts", 6, "areaA"), gap("b/svc.ts", 4, "areaB")];
    const edges = [edge("a/route.ts", "b/svc.ts")]; // crosses areaA → areaB
    const map = routingMap({ areaA: ["a/route.ts"], areaB: ["b/svc.ts"] });
    const slices = buildPlanningSlices({ gaps, edges, areas: [], map });

    const boundary = slices.find((s) => s.kind === "boundary")!;
    expect(boundary.id).toBe("boundary:areaA|areaB");
    expect(boundary.areaIds).toEqual(["areaA", "areaB"]);
    expect(boundary.seedGaps.sort()).toEqual(["a/route.ts", "b/svc.ts"]);
    expect(boundary.priority.areaCount).toBe(2); // cross-Area breadth
  });

  it("groups orphan (no-overview) Unmapped gaps into connected communities", () => {
    const gaps = [
      gap("x/1.ts", 2, null, "unmapped"),
      gap("x/2.ts", 1, null, "unmapped"),
      gap("y/1.ts", 1, null, "unmapped"), // disconnected → its own community
    ];
    const edges = [edge("x/1.ts", "x/2.ts")];
    const map = routingMap({}); // no overviews claim these
    const communities = buildPlanningSlices({ gaps, edges, areas: [], map }).filter(
      (s) => s.areaIds.length === 0,
    );

    expect(communities).toHaveLength(2);
    const seeds = communities.map((c) => c.seedGaps.sort());
    expect(seeds).toContainEqual(["x/1.ts", "x/2.ts"]);
    expect(seeds).toContainEqual(["y/1.ts"]);
  });

  it("is deterministic — same inputs yield identical ids in identical order", () => {
    const gaps = [gap("a/1.ts", 5, "areaA"), gap("b/1.ts", 4, "areaB")];
    const edges = [edge("a/1.ts", "b/1.ts")];
    const map = routingMap({ areaA: ["a/1.ts"], areaB: ["b/1.ts"] });
    const run = () => buildPlanningSlices({ gaps, edges, areas: [], map }).map((s) => s.id);
    expect(run()).toEqual(run());
  });
});

/* ------------------------------------------------------------------------ */
/* selectPlanningSlices                                                      */
/* ------------------------------------------------------------------------ */

describe("selectPlanningSlices", () => {
  it("seats never-touched Areas before high-progress ones (rotation, no cursor)", () => {
    const gaps = [gap("a/1.ts", 9, "areaA"), gap("b/1.ts", 1, "areaB")];
    const map = routingMap({ areaA: ["a/1.ts"], areaB: ["b/1.ts"] });
    const slices = buildPlanningSlices({ gaps, edges: [], areas: [], map });
    // areaA is high-degree but already 90% documented; areaB is untouched.
    const progress = progressByArea([areaCov("areaA", 9, 10), areaCov("areaB", 0, 3)]);

    const [first] = selectPlanningSlices(slices, { scoutBudget: 1, progress });
    expect(first.id).toBe("area:areaB"); // progress asc wins over degree
  });

  it("gives every gap-bearing Area a slice when the budget covers them all", () => {
    const gaps = [gap("a/1.ts", 5, "areaA"), gap("b/1.ts", 4, "areaB"), gap("c/1.ts", 3, "areaC")];
    const map = routingMap({ areaA: ["a/1.ts"], areaB: ["b/1.ts"], areaC: ["c/1.ts"] });
    const slices = buildPlanningSlices({ gaps, edges: [], areas: [], map });
    const selected = selectPlanningSlices(slices, { scoutBudget: 5 });
    const areaIds = selected.flatMap((s) => s.areaIds);
    expect(new Set(areaIds)).toEqual(new Set(["areaA", "areaB", "areaC"]));
  });

  it("returns nothing for a zero budget", () => {
    const gaps = [gap("a/1.ts", 5, "areaA")];
    const map = routingMap({ areaA: ["a/1.ts"] });
    const slices = buildPlanningSlices({ gaps, edges: [], areas: [], map });
    expect(selectPlanningSlices(slices, { scoutBudget: 0 })).toEqual([]);
  });

  // AC: a deterministic ~1000-file fixture with ≥10 Areas, shared high-degree
  // utilities, and ≥3 cross-Area workflows must show high-degree files cannot
  // consume the whole planning budget.
  describe("1000-file fixture", () => {
    const AREAS = 10;
    const FILES_PER_AREA = 100;
    const gaps: CoverageGap[] = [];
    const edges: ImportEdge[] = [];
    const areaFiles: Record<string, string[]> = {};

    // 10 areas × 100 files. Odd-indexed files are gaps (mapped); even are documented.
    for (let a = 0; a < AREAS; a++) {
      const areaId = `area${String(a).padStart(2, "0")}`;
      areaFiles[areaId] = [];
      for (let f = 0; f < FILES_PER_AREA; f++) {
        const path = `${areaId}/f${String(f).padStart(3, "0")}.ts`;
        areaFiles[areaId].push(path);
        if (f % 2 === 1) gaps.push(gap(path, 1, areaId)); // low-degree gap
      }
    }
    // Three shared high-degree utilities, each in area00, imported by ~everyone.
    const utils = ["area00/f001.ts", "area00/f003.ts", "area00/f005.ts"];
    for (const u of utils) {
      for (let a = 0; a < AREAS; a++) {
        for (let f = 0; f < FILES_PER_AREA; f += 10) {
          const importer = `area${String(a).padStart(2, "0")}/f${String(f).padStart(3, "0")}.ts`;
          if (importer !== u) edges.push(edge(importer, u));
        }
      }
    }
    // Bump the utilities' gap degree to reflect their load-bearing weight.
    for (const g of gaps) if (utils.includes(g.path)) g.degree = 500;
    // Three cross-Area workflows: area01→area02, area03→area04, area05→area06.
    edges.push(edge("area01/f011.ts", "area02/f011.ts"));
    edges.push(edge("area03/f011.ts", "area04/f011.ts"));
    edges.push(edge("area05/f011.ts", "area06/f011.ts"));

    const map = routingMap(areaFiles);
    const slices = buildPlanningSlices({ gaps, edges, areas: [], map });

    it("builds a slice for every one of the 10 gap-bearing Areas", () => {
      const areaSliceIds = slices.filter((s) => s.kind === "area").map((s) => s.id);
      expect(areaSliceIds).toHaveLength(AREAS);
    });

    it("finds the cross-Area workflows as Boundary slices", () => {
      const boundaries = slices.filter((s) => s.kind === "boundary");
      const pairs = boundaries.map((b) => b.areaIds.join("|"));
      expect(pairs).toContain("area01|area02");
      expect(pairs).toContain("area03|area04");
      expect(pairs).toContain("area05|area06");
    });

    it("high-degree utilities cannot consume the whole budget — a 6-slice batch spans 6 distinct Areas", () => {
      const selected = selectPlanningSlices(slices, { scoutBudget: 6 });
      expect(selected).toHaveLength(6);
      // The floor seats one Area slice each — 6 distinct Areas, no Area twice,
      // so the degree-500 utilities (all in area00) take at most one slot.
      const areaIds = selected.filter((s) => s.kind === "area").map((s) => s.areaIds[0]);
      expect(new Set(areaIds).size).toBe(6);
      const area00Count = areaIds.filter((id) => id === "area00").length;
      expect(area00Count).toBeLessThanOrEqual(1);
    });

    it("rotates the remaining Areas into a later batch as progress accrues", () => {
      // Batch 1 seats 6 Areas; simulate them documented → high progress.
      const first = selectPlanningSlices(slices, { scoutBudget: 6 });
      const firstAreas = new Set(first.map((s) => s.areaIds[0]));
      const progress = progressByArea(
        [...Object.keys(areaFiles)].map((id) =>
          firstAreas.has(id) ? areaCov(id, 9, 10) : areaCov(id, 0, 10),
        ),
      );
      const second = selectPlanningSlices(slices, { scoutBudget: 6, progress });
      const secondAreas = new Set(second.map((s) => s.areaIds[0]));
      // The 4 previously-starved Areas now lead; batch 2 is mostly fresh Areas.
      const fresh = [...secondAreas].filter((id) => !firstAreas.has(id));
      expect(fresh.length).toBeGreaterThanOrEqual(4);
    });
  });
});
