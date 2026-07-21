/**
 * Planning slices (COD-94, ADR-0031): the deterministic core that turns the live
 * Gap list into the *planning unit* — a mechanically-built candidate scope a
 * scouting Agent turns into page proposals. This module is pure and Agent-free:
 * everything here is fixture-testable, and it is exactly the determinism boundary
 * ADR-0031 draws — scouts and merge (the Agent layer) live elsewhere.
 *
 * Two builders, two responsibilities:
 *
 *   - `buildPlanningSlices` enumerates *all* candidate slices from the gaps,
 *     import edges, Areas, and routing map. Area slices seed one under-documented
 *     Area each (or an Unmapped gap community with no overview); mechanical
 *     Boundary slices seed the gap endpoints of cross-Area import edges, one per
 *     Area pair. Semantic Handoffs (the non-import crossings) are *not* here —
 *     they are Agent-reported and joined in merge (ADR-0031).
 *
 *   - `selectPlanningSlices` bounds that candidate set to the scout budget with a
 *     hard structural floor: every gap-bearing Area gets at most one Area slice
 *     before any second slice is seated, ordered by coverage progress ascending
 *     (never-touched Areas first) so rotation falls out of live Coverage with no
 *     persisted cursor. The remaining budget is filled by greedy marginal gain
 *     with a Jaccard-novelty penalty. Degree is a signal, never the ordering —
 *     a hub-heavy Area cannot consume the whole budget because it is one slice.
 */

import type { CoverageGap, AreaCoverage } from "./coverage";
import type { ImportEdge } from "./code-graph/imports";
import type { RoutingMap } from "./routing-map";
import { roleOf, type PageType, type Role } from "./schema";

export type PlanningSliceKind = "area" | "boundary";

/** A page as a slice points at it — enough to dedup and show at review. */
export type NearbyPage = {
  id: string;
  title: string;
  type: PageType;
  role: Role;
  parent: string | null;
  purpose: string;
};

export type PlanningSlice = {
  /** Stable, content-derived id (`area:<id>`, `community:<path>`, `boundary:<a>|<b>`). */
  id: string;
  kind: PlanningSliceKind;
  /** Seed gap files this slice exists to document (non-Documented). */
  seedGaps: string[];
  /**
   * One-hop inbound/outbound neighbours of the seeds — context for coherent page
   * selection, *including* already-Documented connectors (which never count as
   * target gaps or estimated gain — they are outside `seedGaps`).
   */
  contextFiles: string[];
  /** Import edges among the supplied files (seed ∪ context). */
  edges: ImportEdge[];
  /** Area overview ids crossed — one for `area`, exactly two for `boundary`. Empty for an Unmapped community. */
  areaIds: string[];
  /** Parallel Area titles (a synthetic label for an Unmapped community). */
  areaTitles: string[];
  /** Nearby existing pages from the reverse index over the supplied files. */
  nearbyPages: NearbyPage[];
  /** Selected Area pages plus their ancestors; excludes unrelated wiki structure. */
  areaContext?: NearbyPage[];
  /** Bounded local wiki context supplied to this scout and its cache/evidence hash. */
  planningBrief?: string;
  /** Deterministic priority inputs for selection (never a pre-baked score). */
  priority: {
    /** Distinct seed gaps — the unique-gap signal. */
    uniqueGaps: number;
    /** Max import-graph degree among the seed gaps — the load-bearing signal. */
    degree: number;
    /** Areas crossed — the cross-Area breadth signal (2 for a boundary). */
    areaCount: number;
  };
};

/* ------------------------------------------------------------------------ */
/* Build                                                                     */
/* ------------------------------------------------------------------------ */

/** file → the overview id that claims it (first overview in map order wins),
 *  mirroring `computeCoverage`'s attribution so Areas here match the rollups. */
function areaMembership(map: RoutingMap): {
  areaByFile: Map<string, string>;
  titleById: Map<string, string>;
} {
  const areaByFile = new Map<string, string>();
  const titleById = new Map<string, string>();
  for (const entry of map.pages) {
    if (roleOf(entry) !== "area") continue;
    titleById.set(entry.id, entry.title);
    for (const path of entry.references) {
      if (!areaByFile.has(path)) areaByFile.set(path, entry.id);
    }
  }
  return { areaByFile, titleById };
}

/** Adjacency for one-hop context lookups, both directions. */
function buildAdjacency(edges: readonly ImportEdge[]): {
  out: Map<string, Set<string>>;
  inc: Map<string, Set<string>>;
} {
  const out = new Map<string, Set<string>>();
  const inc = new Map<string, Set<string>>();
  for (const e of edges) {
    (out.get(e.from) ?? out.set(e.from, new Set()).get(e.from)!).add(e.to);
    (inc.get(e.to) ?? inc.set(e.to, new Set()).get(e.to)!).add(e.from);
  }
  return { out, inc };
}

/** One-hop neighbours (both directions) of a seed set, seeds excluded, sorted. */
function oneHopContext(
  seeds: readonly string[],
  adj: { out: Map<string, Set<string>>; inc: Map<string, Set<string>> },
): string[] {
  const seedSet = new Set(seeds);
  const ctx = new Set<string>();
  for (const s of seeds) {
    for (const n of adj.out.get(s) ?? []) if (!seedSet.has(n)) ctx.add(n);
    for (const n of adj.inc.get(s) ?? []) if (!seedSet.has(n)) ctx.add(n);
  }
  return [...ctx].sort();
}

/** Edges with both endpoints inside a supplied file set, in a stable order. */
function edgesAmong(
  files: readonly string[],
  edges: readonly ImportEdge[],
): ImportEdge[] {
  const set = new Set(files);
  return edges
    .filter((e) => set.has(e.from) && set.has(e.to))
    .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
}

/** Nearby existing pages from the reverse index over the supplied files. */
function nearbyPagesFor(
  files: readonly string[],
  map: RoutingMap,
): NearbyPage[] {
  const pageById = new Map(map.pages.map((p) => [p.id, p]));
  const ids = new Set<string>();
  for (const f of files) for (const id of map.byFile[f] ?? []) ids.add(id);
  return [...ids]
    .map((id) => pageById.get(id))
    .filter((p): p is NonNullable<typeof p> => Boolean(p))
    .map((p) => ({
      id: p.id,
      title: p.title,
      type: p.type,
      role: roleOf(p),
      parent: p.parent,
      purpose: p.purpose,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function areaContextFor(areaIds: readonly string[], map: RoutingMap): NearbyPage[] {
  const pageById = new Map(map.pages.map((page) => [page.id, page]));
  const ids = new Set<string>();
  for (const areaId of areaIds) {
    let page = pageById.get(areaId);
    while (page) {
      ids.add(page.id);
      page = page.parent ? pageById.get(page.parent) : undefined;
    }
  }
  return [...ids]
    .map((id) => pageById.get(id))
    .filter((page): page is NonNullable<typeof page> => Boolean(page))
    .map((page) => ({
      id: page.id,
      title: page.title,
      type: page.type,
      role: roleOf(page),
      parent: page.parent,
      purpose: page.purpose,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Connected components among a set of files, using only edges internal to it. */
function connectedComponents(
  files: readonly string[],
  edges: readonly ImportEdge[],
): string[][] {
  const inSet = new Set(files);
  const adj = new Map<string, Set<string>>();
  for (const f of files) adj.set(f, new Set());
  for (const e of edges) {
    if (!inSet.has(e.from) || !inSet.has(e.to)) continue;
    adj.get(e.from)!.add(e.to);
    adj.get(e.to)!.add(e.from);
  }
  const seen = new Set<string>();
  const components: string[][] = [];
  for (const start of [...files].sort()) {
    if (seen.has(start)) continue;
    const stack = [start];
    const comp: string[] = [];
    seen.add(start);
    while (stack.length) {
      const cur = stack.pop()!;
      comp.push(cur);
      for (const n of adj.get(cur) ?? []) {
        if (!seen.has(n)) {
          seen.add(n);
          stack.push(n);
        }
      }
    }
    components.push(comp.sort());
  }
  return components;
}

/**
 * Enumerate every candidate Planning slice from the live inputs. Deterministic:
 * same inputs → identical slices in identical order. Ordering is Area slices
 * (progress-agnostic here — `selectPlanningSlices` applies the rotation order),
 * then Unmapped communities, then Boundary slices, each internally stable.
 */
export function buildPlanningSlices(input: {
  gaps: readonly CoverageGap[];
  edges: readonly ImportEdge[];
  areas: readonly AreaCoverage[];
  map: RoutingMap;
}): PlanningSlice[] {
  const { gaps, edges, map } = input;
  const { areaByFile, titleById } = areaMembership(map);
  const adj = buildAdjacency(edges);
  const degreeByGap = new Map(gaps.map((g) => [g.path, g.degree]));

  const slices: PlanningSlice[] = [];

  const finish = (
    id: string,
    kind: PlanningSliceKind,
    seedGaps: string[],
    areaIds: string[],
    areaTitles: string[],
  ): PlanningSlice => {
    const contextFiles = oneHopContext(seedGaps, adj);
    const supplied = [...seedGaps, ...contextFiles];
    const nearbyPages = nearbyPagesFor(supplied, map);
    const areaContext = areaContextFor(areaIds, map);
    const localPages = [...areaContext, ...nearbyPages].filter(
      (page, index, pages) => pages.findIndex((candidate) => candidate.id === page.id) === index,
    );
    return {
      id,
      kind,
      seedGaps,
      contextFiles,
      edges: edgesAmong(supplied, edges),
      areaIds,
      areaTitles,
      nearbyPages,
      areaContext,
      planningBrief: JSON.stringify({ pages: localPages }),
      priority: {
        uniqueGaps: seedGaps.length,
        degree: seedGaps.reduce((m, p) => Math.max(m, degreeByGap.get(p) ?? 0), 0),
        areaCount: Math.max(areaIds.length, 1),
      },
    };
  };

  /* Area slices — one per gap-bearing overview, seeds in Gap-list (degree) order. */
  const gapsByArea = new Map<string, string[]>();
  const orphanGaps: string[] = [];
  for (const g of gaps) {
    const areaId = g.area?.id ?? areaByFile.get(g.path);
    if (areaId) {
      (gapsByArea.get(areaId) ?? gapsByArea.set(areaId, []).get(areaId)!).push(g.path);
    } else {
      orphanGaps.push(g.path);
    }
  }
  for (const areaId of [...gapsByArea.keys()].sort()) {
    const seeds = gapsByArea.get(areaId)!;
    const title = titleById.get(areaId) ?? areaId;
    slices.push(finish(`area:${areaId}`, "area", seeds, [areaId], [title]));
  }

  /* Unmapped communities — connected components of orphan (no-overview) gaps. */
  for (const comp of connectedComponents(orphanGaps, edges)) {
    slices.push(finish(`community:${comp[0]}`, "area", comp, [], ["Unmapped community"]));
  }

  /* Mechanical Boundary slices — one per Area pair joined by a cross-Area import
     edge whose endpoints include at least one gap. Seeds are the gap endpoints. */
  const gapSet = new Set(gaps.map((g) => g.path));
  const boundarySeeds = new Map<string, Set<string>>();
  const boundaryAreas = new Map<string, [string, string]>();
  for (const e of edges) {
    const a = areaByFile.get(e.from);
    const b = areaByFile.get(e.to);
    if (!a || !b || a === b) continue; // both must be claimed, and cross an Area
    if (!gapSet.has(e.from) && !gapSet.has(e.to)) continue; // must touch a gap
    const [x, y] = a < b ? [a, b] : [b, a];
    const key = `${x}|${y}`;
    const seeds = boundarySeeds.get(key) ?? boundarySeeds.set(key, new Set()).get(key)!;
    if (gapSet.has(e.from)) seeds.add(e.from);
    if (gapSet.has(e.to)) seeds.add(e.to);
    boundaryAreas.set(key, [x, y]);
  }
  for (const key of [...boundarySeeds.keys()].sort()) {
    const [x, y] = boundaryAreas.get(key)!;
    const seeds = [...boundarySeeds.get(key)!].sort();
    const titles = [titleById.get(x) ?? x, titleById.get(y) ?? y];
    slices.push(finish(`boundary:${key}`, "boundary", seeds, [x, y], titles));
  }

  return slices;
}

/* ------------------------------------------------------------------------ */
/* Select                                                                    */
/* ------------------------------------------------------------------------ */

/** Coverage progress per Area overview id — fraction of claimed files Documented. */
export function progressByArea(areas: readonly AreaCoverage[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const a of areas) {
    m.set(a.overview.id, a.total > 0 ? a.documented / a.total : 0);
  }
  return m;
}

/** Jaccard overlap of two file sets — the novelty distance (ADR-0018 lineage). */
function jaccard(a: Set<string>, b: readonly string[]): number {
  if (a.size === 0 && b.length === 0) return 0;
  let inter = 0;
  for (const x of b) if (a.has(x)) inter++;
  const union = a.size + b.length - inter;
  return union === 0 ? 0 : inter / union;
}

/** Weight of the novelty penalty relative to unique-gap gain in round-2 fill. */
const NOVELTY_WEIGHT = 2;

/**
 * Bound the candidate slices to the scout budget with ADR-0031's selection.
 *
 * Round 1 (hard floor): seat Area slices — one per gap-bearing Area — ordered by
 * coverage progress ascending (never-touched Areas first, so rotation is derived
 * from live Coverage), then max seed degree descending, then stable id. This is
 * the structural guarantee that a hub-heavy Area cannot consume the whole budget
 * and that every gap-bearing Area is eligible.
 *
 * Round 2 (fill): spend any remaining budget on the rest (Boundary + community
 * slices) by greedy marginal gain — new unique gaps + cross-Area breadth + a
 * normalized degree tiebreaker, minus a Jaccard-novelty penalty against the
 * already-selected file sets. Degree never dominates unique-gap coverage.
 */
export function selectPlanningSlices(
  slices: readonly PlanningSlice[],
  opts: { scoutBudget: number; progress?: Map<string, number> },
): PlanningSlice[] {
  const budget = Math.max(0, Math.floor(opts.scoutBudget));
  if (budget === 0) return [];
  const progress = opts.progress ?? new Map<string, number>();

  const areaSlices = slices.filter((s) => s.kind === "area" && s.areaIds.length === 1);
  const rest = slices.filter((s) => !(s.kind === "area" && s.areaIds.length === 1));

  const progressOf = (s: PlanningSlice) => progress.get(s.areaIds[0]) ?? 0;

  // Round 1: the floor — progress asc, degree desc, id asc.
  const floor = [...areaSlices].sort(
    (a, b) =>
      progressOf(a) - progressOf(b) ||
      b.priority.degree - a.priority.degree ||
      a.id.localeCompare(b.id),
  );

  const selected: PlanningSlice[] = [];
  const coveredGaps = new Set<string>();
  const selectedFiles: Set<string>[] = [];
  const seat = (s: PlanningSlice) => {
    selected.push(s);
    for (const g of s.seedGaps) coveredGaps.add(g);
    selectedFiles.push(new Set([...s.seedGaps, ...s.contextFiles]));
  };

  for (const s of floor) {
    if (selected.length >= budget) break;
    seat(s);
  }

  // Round 2: greedy marginal gain over the remaining candidates.
  const maxDegree = Math.max(1, ...slices.map((s) => s.priority.degree));
  const pool = [...rest];
  while (selected.length < budget && pool.length > 0) {
    let bestIdx = -1;
    let bestScore = -Infinity;
    for (let i = 0; i < pool.length; i++) {
      const s = pool[i];
      const newGaps = s.seedGaps.reduce((n, g) => n + (coveredGaps.has(g) ? 0 : 1), 0);
      const files = [...s.seedGaps, ...s.contextFiles];
      const novelty = selectedFiles.reduce((m, sel) => Math.max(m, jaccard(sel, files)), 0);
      const score =
        newGaps +
        s.priority.areaCount +
        s.priority.degree / maxDegree -
        NOVELTY_WEIGHT * novelty;
      if (score > bestScore || (score === bestScore && bestIdx >= 0 && s.id < pool[bestIdx].id)) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    seat(pool[bestIdx]);
    pool.splice(bestIdx, 1);
  }

  return selected;
}
