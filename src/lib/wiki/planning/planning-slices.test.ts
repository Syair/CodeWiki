import { describe, it, expect } from "vitest";
import {
  buildPlanningSlices,
  selectPlanningSlices,
  progressByArea,
  boundScoutSliceEvidence,
  serializeScoutSliceEvidence,
  type PlanningSlice,
} from "./planning-slices";
import {
  MAX_SLICE_TARGETS,
  MAX_SLICE_CONTEXT_FILES,
  MAX_SLICE_EDGES,
  MAX_FRONTIER_EDGES,
  MAX_SLICE_EVIDENCE_CHARS,
  MAX_NEARBY_PAGES,
  MAX_SCOUT_EVIDENCE_CHARS,
  MAX_SCOUT_EVIDENCE_TOKENS,
  MAX_SCOUT_PAGE_FIELD_CHARS,
} from "./planning-contract";
import { CHARS_PER_TOKEN } from "@/lib/agents/token-usage";
import type { CoverageGap, AreaCoverage } from "@/lib/wiki/coverage/coverage";
import type { ImportEdge } from "@/lib/code/graph/imports";
import type { RoutingMap } from "@/lib/wiki/store/routing-map";

/* ------------------------------------------------------------------------ */
/* Fixture helpers                                                           */
/* ------------------------------------------------------------------------ */

const stub = (id: string) => ({ id, slug: id, title: id.toUpperCase(), url: `/${id}` });

const gap = (
  path: string,
  degree: number,
  areaId: string | null,
  tier: "unmapped" | "mapped" = "mapped",
): CoverageGap => ({ path, tier, degree, betweenness: 0, bridge: false, area: areaId ? stub(areaId) : null });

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

  describe("Area context walks the forest once, whatever the parent pointers say (COD-199)", () => {
    const areaContextIds = (parents: Record<string, string | null>) => {
      const map = routingMap({ areaA: ["a/1.ts"], mid: [], top: [] });
      for (const page of map.pages) {
        if (page.id in parents) page.parent = parents[page.id];
      }
      const slices = buildPlanningSlices({ gaps: [gap("a/1.ts", 1, "areaA")], edges: [], areas: [], map });
      return byId(slices).get("area:areaA")!.areaContext?.map((page) => page.id);
    };

    it("lists the Area, then its ancestors nearest first, on an ordinary chain", () => {
      expect(areaContextIds({ areaA: "mid", mid: "top" })).toEqual(["areaA", "mid", "top"]);
    });

    it("terminates on a self-parented Area", () => {
      expect(areaContextIds({ areaA: "areaA" })).toEqual(["areaA"]);
    });

    it("terminates on an Area → Category → Area loop, listing each Page once", () => {
      expect(areaContextIds({ areaA: "mid", mid: "areaA" })).toEqual(["areaA", "mid"]);
      expect(areaContextIds({ areaA: "mid", mid: "top", top: "mid" })).toEqual(["areaA", "mid", "top"]);
    });

    it("ends the chain at a dangling parent", () => {
      expect(areaContextIds({ areaA: "ghost" })).toEqual(["areaA"]);
      expect(areaContextIds({ areaA: "mid", mid: "ghost" })).toEqual(["areaA", "mid"]);
    });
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

  it("ranks and caps a hot file's nearby Pages deterministically", () => {
    const hot = "src/hot.ts";
    const local = "src/local.ts";
    const hotPageIds = Array.from({ length: 1_200 }, (_, index) =>
      `hot-${String(index).padStart(4, "0")}`,
    );
    const docs = Object.fromEntries(
      [...hotPageIds].reverse().map((id) => [id, [hot]]),
    );
    docs.local = [hot, local];
    const map = routingMap({ app: [hot] }, docs);
    const longField = "A very long title and purpose. ".repeat(500);
    for (const page of map.pages) {
      page.title = longField;
      page.purpose = longField;
    }
    const [slice] = buildPlanningSlices({
      gaps: [gap(hot, 5, "app")],
      edges: [edge(hot, local)],
      areas: [],
      map,
    });

    expect(slice.nearbyPages).toHaveLength(MAX_NEARBY_PAGES);
    expect(slice.nearbyPages[0]?.id).toBe("local"); // two-file overlap wins
    expect(slice.nearbyPages.every((page) => page.title.length <= MAX_SCOUT_PAGE_FIELD_CHARS)).toBe(true);
    expect(slice.nearbyPages.every((page) => page.purpose.length <= MAX_SCOUT_PAGE_FIELD_CHARS)).toBe(true);
    const boundedSerialization = serializeScoutSliceEvidence({
      areaContext: slice.areaContext ?? [],
      nearbyPages: slice.nearbyPages,
      planningBrief: slice.planningBrief,
    });
    expect(boundedSerialization.length).toBeLessThanOrEqual(MAX_SCOUT_EVIDENCE_CHARS);
    expect(Math.ceil(boundedSerialization.length / CHARS_PER_TOKEN)).toBeLessThanOrEqual(
      MAX_SCOUT_EVIDENCE_TOKENS,
    );
    expect(slice.nearbyPages.slice(1).map((page) => page.id)).toEqual(
      ["app", ...hotPageIds].slice(0, MAX_NEARBY_PAGES - 1),
    );
    const brief = JSON.parse(slice.planningBrief ?? "{}") as {
      pages: Array<{ id: string }>;
    };
    expect(brief.pages.map((page) => page.id)).toContain("app");
    expect(brief.pages.map((page) => page.id)).toContain("local");

    const normalized = boundScoutSliceEvidence({
      areaContext: [
        {
          id: "app",
          title: longField,
          type: "overview",
          role: "area",
          parent: null,
          purpose: longField,
        },
        {
          id: "root",
          title: longField,
          type: "overview",
          role: "category",
          parent: null,
          purpose: longField,
        },
        ...Array.from({ length: 20 }, (_, index) => ({
          id: `ancestor-${index}`,
          title: longField,
          type: "overview" as const,
          role: "category" as const,
          parent: null,
          purpose: longField,
        })),
      ],
      nearbyPages: [
        {
          id: "local",
          title: longField,
          type: "module",
          role: "content",
          parent: "app",
          purpose: longField,
        },
        ...hotPageIds.map((id) => ({
          id,
          title: longField,
          type: "module" as const,
          role: "content" as const,
          parent: "app",
          purpose: longField,
        })),
      ],
      planningBrief: "not-json ".repeat(10_000),
    });
    const normalizedSerialization = serializeScoutSliceEvidence(normalized);
    expect(normalizedSerialization.length).toBeLessThanOrEqual(MAX_SCOUT_EVIDENCE_CHARS);
    expect(Math.ceil(normalizedSerialization.length / CHARS_PER_TOKEN)).toBeLessThanOrEqual(
      MAX_SCOUT_EVIDENCE_TOKENS,
    );
    expect(normalized.areaContext.some((page) => page.role === "area")).toBe(true);
    expect(normalized.areaContext[0]?.id).toBe("app");
    expect(normalized.areaContext.map((page) => page.id)).toContain("root");
    expect(normalized.nearbyPages[0]?.id).toBe("local");
    expect(JSON.parse(normalized.planningBrief ?? "{}")).toHaveProperty("pages");

    // Reverse-index insertion order must not affect the relevance order.
    const reorderedDocs = Object.fromEntries(
      [...hotPageIds].map((id) => [id, [hot]]),
    );
    reorderedDocs.local = [hot, local];
    const [reordered] = buildPlanningSlices({
      gaps: [gap(hot, 5, "app")],
      edges: [edge(hot, local)],
      areas: [],
      map: routingMap({ app: [hot] }, reorderedDocs),
    });
    expect(reordered.nearbyPages.map((page) => page.id)).toEqual(
      slice.nearbyPages.map((page) => page.id),
    );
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

  it("indexes edges once instead of rescanning/sorting the full graph per slice", () => {
    const files = Array.from({ length: 2_000 }, (_, i) => `unrelated/f${i}.ts`);
    const edges = files.slice(1).map((file, i) => edge(files[i], file));
    const areaFiles = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`area${i}`, [`area${i}/gap.ts`]]),
    );
    const gaps = Object.keys(areaFiles).map((id) => gap(`${id}/gap.ts`, 1, id));
    const counts = { index: 0, candidates: 0, sorts: 0, assemblies: 0 };
    const slices = buildPlanningSlices({
      gaps,
      edges,
      areas: [],
      map: routingMap(areaFiles),
      observer: {
        onIndexEdge: () => counts.index++,
        onCandidateEdge: () => counts.candidates++,
        onGlobalSort: () => counts.sorts++,
        onAssemble: () => counts.assemblies++,
      },
    });

    expect(slices).toHaveLength(20);
    expect(counts.index).toBe(edges.length);
    expect(counts.sorts).toBe(1);
    expect(counts.candidates).toBeLessThan(edges.length);
    expect(counts.assemblies).toBeLessThanOrEqual(slices.length * 6);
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

    it("covers every one of the 10 gap-bearing Areas with bounded micro-slices", () => {
      const areaSlices = slices.filter((s) => s.kind === "area");
      // COD-107: a 50-gap Area subdivides — every Area is still represented,
      // and no single Agent-visible slice exceeds the target cap.
      expect(new Set(areaSlices.map((s) => s.areaIds[0])).size).toBe(AREAS);
      for (const s of areaSlices) {
        expect(s.seedGaps.length).toBeLessThanOrEqual(MAX_SLICE_TARGETS);
      }
    });

    it("partitions each Area's gaps across its micro-slices — one owner per gap", () => {
      const byArea = new Map<string, string[]>();
      for (const s of slices.filter((s) => s.kind === "area")) {
        byArea.set(s.areaIds[0], [...(byArea.get(s.areaIds[0]) ?? []), ...s.seedGaps]);
      }
      for (const [areaId, seeded] of byArea) {
        const expected = gaps.filter((g) => g.area?.id === areaId).map((g) => g.path);
        expect([...seeded].sort()).toEqual([...expected].sort()); // all owned…
        expect(new Set(seeded).size).toBe(seeded.length); // …exactly once
      }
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

    it("never permanently starves a gap across successive batches", () => {
      // Simulate real rotation: select a batch, mark its seeds Documented,
      // rebuild from the shrunken gap list, repeat. Every one of the ~500
      // gaps must eventually be seeded — no slice can hide forever behind
      // the floor or the novelty penalty.
      let remaining = [...gaps];
      const extraDocs = new Map<string, number>();
      let iterations = 0;
      while (remaining.length > 0 && iterations < 60) {
        iterations += 1;
        const live = buildPlanningSlices({ gaps: remaining, edges, areas: [], map });
        const progress = new Map<string, number>();
        for (let a = 0; a < AREAS; a++) {
          const id = `area${String(a).padStart(2, "0")}`;
          progress.set(id, (50 + (extraDocs.get(id) ?? 0)) / FILES_PER_AREA);
        }
        const batch = selectPlanningSlices(live, { scoutBudget: 8, progress });
        expect(batch.length).toBeGreaterThan(0);
        const seeded = new Set(batch.flatMap((s) => s.seedGaps));
        for (const g of remaining) {
          if (seeded.has(g.path) && g.area) {
            extraDocs.set(g.area.id, (extraDocs.get(g.area.id) ?? 0) + 1);
          }
        }
        remaining = remaining.filter((g) => !seeded.has(g.path));
      }
      expect(remaining).toEqual([]);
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

/* ------------------------------------------------------------------------ */
/* Micro-slice subdivision (COD-107)                                         */
/* ------------------------------------------------------------------------ */

describe("micro-slice subdivision (COD-107)", () => {
  // One workflow crossing four folders (ui → routes → services → persistence)
  // inside an Area that also has 30 unrelated single-file gaps, so the Area is
  // far over the target cap and must subdivide.
  const workflow = [
    "ui/login-form.ts",
    "routes/login-route.ts",
    "services/login-service.ts",
    "persistence/login-store.ts",
  ];
  const workflowEdges = [
    edge(workflow[0], workflow[1]),
    edge(workflow[1], workflow[2]),
    edge(workflow[2], workflow[3]),
  ];
  const leftovers = Array.from(
    { length: 30 },
    (_, i) => `misc/leaf${String(i).padStart(2, "0")}.ts`,
  );
  const appFiles = [...workflow, ...leftovers];
  const appGaps = appFiles.map((p) => gap(p, 1, "app"));
  const appMap = routingMap({ app: appFiles });
  const build = () =>
    buildPlanningSlices({ gaps: appGaps, edges: workflowEdges, areas: [], map: appMap });

  it("keeps an import-connected workflow whole across four folders", () => {
    const slices = build();
    const holder = slices.find((s) => s.seedGaps.includes(workflow[0]));
    expect(holder).toBeDefined();
    for (const file of workflow) expect(holder!.seedGaps).toContain(file);
    // …and the Area itself was subdivided into bounded micro-slices.
    const micro = slices.filter((s) => s.id.startsWith("area:app/"));
    expect(micro.length).toBeGreaterThan(1);
    for (const s of micro) {
      expect(s.seedGaps.length).toBeLessThanOrEqual(MAX_SLICE_TARGETS);
    }
  });

  it("is deterministic: identical inputs give identical ids and order", () => {
    expect(build().map((s) => s.id)).toEqual(build().map((s) => s.id));
  });

  it("keeps gaps joined only through a documented connector in one unit", () => {
    // x/a.ts → shared/connector.ts ← y/b.ts; the connector is Documented and
    // NOT a gap. 12 unrelated leaves force the Area over the cap.
    const leaves = Array.from({ length: 12 }, (_, i) => `misc/l${String(i).padStart(2, "0")}.ts`);
    const files = ["x/a.ts", "y/b.ts", "shared/connector.ts", ...leaves];
    const gaps2 = ["x/a.ts", "y/b.ts", ...leaves].map((p) => gap(p, 1, "app2"));
    const edges2 = [edge("x/a.ts", "shared/connector.ts"), edge("y/b.ts", "shared/connector.ts")];
    const map2 = routingMap({ app2: files }, { connectorDoc: ["shared/connector.ts"] });
    const slices = buildPlanningSlices({ gaps: gaps2, edges: edges2, areas: [], map: map2 });
    const holder = slices.find((s) => s.seedGaps.includes("x/a.ts"));
    expect(holder!.seedGaps).toContain("y/b.ts");
    // The connector itself is context, never a Coverage target.
    expect(holder!.seedGaps).not.toContain("shared/connector.ts");
    expect(holder!.contextFiles).toContain("shared/connector.ts");
  });

  it("splits an over-cap connected unit by directory locality and retains typed frontier edges", () => {
    // One 30-file import chain across three folders (10 files each) — a single
    // connected unit far over the cap, so a controlled split is forced.
    const dirs = ["api", "db", "svc"];
    const chain = dirs.flatMap((d) =>
      Array.from({ length: 10 }, (_, i) => `${d}/f${String(i).padStart(3, "0")}.ts`),
    );
    const chainEdges = chain.slice(1).map((file, i) => edge(chain[i], file));
    const gaps3 = chain.map((p) => gap(p, 1, "big"));
    const slices = buildPlanningSlices({
      gaps: gaps3,
      edges: chainEdges,
      areas: [],
      map: routingMap({ big: chain }),
    });
    const micro = slices.filter((s) => s.kind === "area");
    expect(micro.length).toBeGreaterThan(1);
    for (const s of micro) {
      expect(s.seedGaps.length).toBeLessThanOrEqual(MAX_SLICE_TARGETS);
      // Directory locality guided the split: each micro-slice is one folder.
      expect(new Set(s.seedGaps.map((f) => f.split("/")[0])).size).toBe(1);
    }
    // The cut chain edge api/f009 → db/f000 survives as typed frontier
    // evidence on the api-side micro-slice.
    const apiSlice = micro.find((s) => s.seedGaps.includes("api/f009.ts"))!;
    expect(apiSlice.frontierEdges).toContainEqual(edge("api/f009.ts", "db/f000.ts"));
    for (const s of micro) {
      expect((s.frontierEdges ?? []).length).toBeLessThanOrEqual(MAX_FRONTIER_EDGES);
    }
  });

  it("bounds context files, edges, and serialized evidence under dense fan-out", () => {
    // 12 seeds each importing 40 shared context files → far over every cap.
    const seeds = Array.from({ length: 12 }, (_, i) => `core/s${String(i).padStart(2, "0")}.ts`);
    const ctx = Array.from({ length: 40 }, (_, i) => `lib/c${String(i).padStart(2, "0")}.ts`);
    const denseEdges = seeds.flatMap((s) => ctx.map((c) => edge(s, c)));
    const gaps4 = seeds.map((p) => gap(p, 1, "dense"));
    const [slice] = buildPlanningSlices({
      gaps: gaps4,
      edges: denseEdges,
      areas: [],
      map: routingMap({ dense: [...seeds, ...ctx] }),
    }).filter((s) => s.kind === "area");
    expect(slice.contextFiles.length).toBeLessThanOrEqual(MAX_SLICE_CONTEXT_FILES);
    expect(slice.edges.length).toBeLessThanOrEqual(MAX_SLICE_EDGES);
    const serialized = JSON.stringify({
      seedGaps: slice.seedGaps,
      contextFiles: slice.contextFiles,
      edges: slice.edges,
      planningBrief: slice.planningBrief,
    });
    expect(serialized.length).toBeLessThanOrEqual(MAX_SLICE_EVIDENCE_CHARS);
  });

  it("subdivides an oversized cross-Area boundary instead of bypassing target caps", () => {
    const left = Array.from({ length: 20 }, (_, i) => `left/f${String(i).padStart(2, "0")}.ts`);
    const right = Array.from({ length: 20 }, (_, i) => `right/f${String(i).padStart(2, "0")}.ts`);
    const boundaryEdges = left.map((file, index) => edge(file, right[index]));
    const boundaryGaps = [
      ...left.map((path) => gap(path, 1, "left")),
      ...right.map((path) => gap(path, 1, "right")),
    ];
    const boundaries = buildPlanningSlices({
      gaps: boundaryGaps,
      edges: boundaryEdges,
      areas: [],
      map: routingMap({ left, right }),
    }).filter((slice) => slice.kind === "boundary");

    expect(boundaries.length).toBeGreaterThan(1);
    expect(boundaries.every((slice) => slice.seedGaps.length <= MAX_SLICE_TARGETS)).toBe(true);
    expect(new Set(boundaries.flatMap((slice) => slice.seedGaps))).toEqual(
      new Set([...left, ...right]),
    );
  });

  it("keeps unaffected micro-slice ids when a change lands in another directory bucket", () => {
    const before = build().map((s) => s.id);
    // A new gap appears under ui/ — misc/ and other buckets must keep their ids.
    const grownFiles = [...appFiles, "ui/register-form.ts"];
    const grownGaps = [...appGaps, gap("ui/register-form.ts", 1, "app")];
    const after = buildPlanningSlices({
      gaps: grownGaps,
      edges: workflowEdges,
      areas: [],
      map: routingMap({ app: grownFiles }),
    }).map((s) => s.id);
    const beforeMisc = before.filter((id) => id.includes("/misc/"));
    const afterMisc = after.filter((id) => id.includes("/misc/"));
    expect(afterMisc).toEqual(beforeMisc);
  });

  it("floor-seats at most one micro-slice per Area, keeping the rest eligible", () => {
    // Two oversized Areas; a 2-slice budget must span both, not double-book one.
    const mk = (areaId: string, dir: string) =>
      Array.from({ length: 20 }, (_, i) => `${dir}/g${String(i).padStart(2, "0")}.ts`);
    const aFiles = mk("a1", "alpha");
    const bFiles = mk("a2", "beta");
    const gaps5 = [
      ...aFiles.map((p) => gap(p, 1, "a1")),
      ...bFiles.map((p) => gap(p, 1, "a2")),
    ];
    const slices = buildPlanningSlices({
      gaps: gaps5,
      edges: [],
      areas: [],
      map: routingMap({ a1: aFiles, a2: bFiles }),
    });
    const selected = selectPlanningSlices(slices, { scoutBudget: 2 });
    expect(selected.map((s) => s.areaIds[0]).sort()).toEqual(["a1", "a2"]);
    // A bigger budget can then seat the leftover micro-slices of either Area.
    const wide = selectPlanningSlices(slices, { scoutBudget: 4 });
    expect(wide).toHaveLength(4);
  });
});
