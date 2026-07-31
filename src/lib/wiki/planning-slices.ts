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
 *     An oversized Area or Unmapped scope is deterministically subdivided into
 *     graph-first **micro-slices** (COD-107): import-connected units stay whole
 *     across folders, directory locality only packs small units or splits one
 *     over the hard cap, and every Agent-visible slice is bounded — targets,
 *     context, edges, brief, and serialized evidence — with the workflow edges a
 *     bound cut off retained as typed `frontierEdges`.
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

/* ------------------------------------------------------------------------ */
/* Micro-slice bounds (COD-107)                                              */
/* ------------------------------------------------------------------------ */
/*
 * Hard caps on what one scout invocation may see. Rationale: a scout works
 * well on a coherent workflow-sized scope (~a dozen targets); context and
 * edges exist to orient, not to re-grow the scope; and the serialized
 * evidence must stay a small fraction of any Agent's context window so the
 * prompt, retry feedback, and output all fit (a COD-105 scoped allowlist also
 * stays reviewable at this size). These are enforced bounds with tests —
 * never prompt-only guidance.
 */

/** Max seed (target) gap files per Agent-visible micro-slice. */
export const MAX_SLICE_TARGETS = 12;
/** Max one-hop context files kept after ranking (≈2× targets — enough to see
 * every side of a workflow without becoming a second scope). */
export const MAX_SLICE_CONTEXT_FILES = 24;
/** Max import edges serialized into the slice. */
export const MAX_SLICE_EDGES = 80;
/** Max retained frontier edges (workflow continuations leaving the slice). */
export const MAX_FRONTIER_EDGES = 40;
/** Max wiki pages serialized into the local Planning Brief. */
export const MAX_BRIEF_PAGES = 24;
/** Ceiling on the serialized evidence payload (seeds + context + edges +
 * brief) — ~8k tokens at 4 chars/token, well inside every Agent's window. */
export const MAX_SLICE_EVIDENCE_CHARS = 32_000;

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
  /**
   * Typed frontier evidence (COD-107): import edges with exactly one endpoint
   * among this slice's seeds — the workflow continuations crossing the
   * micro-slice boundary (into a connector, another micro-slice's targets, or
   * beyond the supplied evidence). Edges whose far endpoint is entirely
   * outside the supplied evidence rank first under the cap. Kept so follow-up
   * scheduling can continue a workflow across batches; never part of the
   * scout prompt or its cache identity.
   */
  frontierEdges?: ImportEdge[];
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

/* ------------------------------------------------------------------------ */
/* Micro-slice subdivision (COD-107)                                         */
/* ------------------------------------------------------------------------ */

function dirOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index === -1 ? "." : path.slice(0, index);
}

/** Cap-sized runs over a path-sorted list — the last resort of a forced split. */
function chunkSorted(files: readonly string[], cap: number): string[][] {
  const sorted = [...files].sort();
  const chunks: string[][] = [];
  for (let i = 0; i < sorted.length; i += cap) chunks.push(sorted.slice(i, i + cap));
  return chunks;
}

/**
 * Controlled split of ONE oversized import-connected unit. Only a hard cap may
 * break a unit, and directory locality is the split guide — whole directories
 * stay together when they fit, and only a directory bigger than the cap falls
 * back to path-run chunking. Locality partitions here; it never *joins* files
 * the graph did not join.
 */
function splitUnitByLocality(unit: readonly string[], cap: number): string[][] {
  const byDir = new Map<string, string[]>();
  for (const file of unit) {
    const dir = dirOf(file);
    (byDir.get(dir) ?? byDir.set(dir, []).get(dir)!).push(file);
  }
  const bins: string[][] = [];
  let current: string[] = [];
  const flush = () => {
    if (current.length) bins.push([...current].sort());
    current = [];
  };
  for (const dir of [...byDir.keys()].sort()) {
    const group = byDir.get(dir)!;
    if (group.length > cap) {
      flush();
      bins.push(...chunkSorted(group, cap));
      continue;
    }
    if (current.length + group.length > cap) flush();
    current.push(...group);
  }
  flush();
  return bins;
}

/**
 * Deterministic subdivision of an oversized seed set into micro-slices
 * (COD-107). Graph-first:
 *
 *   1. Units are connected components over the seeds *plus their one-hop
 *      connectors*, projected back onto the seeds — two gaps joined only
 *      through a documented connector file still land in one unit, so a
 *      workflow crossing UI/route/service/persistence folders stays whole.
 *   2. Only a unit larger than {@link MAX_SLICE_TARGETS} is split, by
 *      {@link splitUnitByLocality}.
 *   3. Small units pack into bins bucketed by the directory of their first
 *      file. Packing never crosses a bucket, so an edit re-bins at most its
 *      own directory bucket and every other micro-slice keeps its identity
 *      (local scout-cache invalidation).
 *
 * Ownership policy: the returned bins partition the seeds — every live gap is
 * a target of exactly one micro-slice; connector files appear only as context
 * and are never counted as Coverage targets.
 */
function subdivideSeeds(
  seeds: readonly string[],
  edges: readonly ImportEdge[],
  adj: { out: Map<string, Set<string>>; inc: Map<string, Set<string>> },
): string[][] {
  if (seeds.length <= MAX_SLICE_TARGETS) return [[...seeds]];

  const seedSet = new Set(seeds);
  const union = [...seeds, ...oneHopContext(seeds, adj)];
  const units = connectedComponents(union, edges)
    .map((component) => component.filter((file) => seedSet.has(file)))
    .filter((unit) => unit.length > 0);

  const bounded = units.flatMap((unit) =>
    unit.length > MAX_SLICE_TARGETS
      ? splitUnitByLocality(unit, MAX_SLICE_TARGETS)
      : [unit],
  );

  const buckets = new Map<string, string[][]>();
  for (const unit of bounded) {
    const key = dirOf(unit[0]);
    (buckets.get(key) ?? buckets.set(key, []).get(key)!).push(unit);
  }
  const bins: string[][] = [];
  for (const key of [...buckets.keys()].sort()) {
    const inBucket = [...buckets.get(key)!].sort((a, b) => a[0].localeCompare(b[0]));
    let current: string[] = [];
    for (const unit of inBucket) {
      if (current.length + unit.length > MAX_SLICE_TARGETS && current.length) {
        bins.push(current);
        current = [];
      }
      current.push(...unit);
    }
    if (current.length) bins.push(current);
  }
  return bins
    .map((bin) => [...bin].sort())
    .sort((a, b) => a[0].localeCompare(b[0]));
}

/**
 * Enumerate every candidate Planning slice from the live inputs. Deterministic:
 * same inputs → identical slices in identical order. Ordering is Area slices
 * (progress-agnostic here — `selectPlanningSlices` applies the rotation order),
 * then Unmapped communities, then Boundary slices, each internally stable.
 *
 * An oversized Area or Unmapped scope is subdivided into bounded, graph-first
 * micro-slices before any Agent sees it ({@link subdivideSeeds}); every slice's
 * context, edges, brief, and serialized evidence are capped by the COD-107
 * bounds, with frontier edges retained as typed evidence.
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

  const documented = (file: string) => (map.byFile[file] ?? []).length > 0;

  /** One-hop connectors ranked by usefulness: files touching more seeds first,
   * documented connectors before undocumented ones, then path. The rank picks
   * *which* connectors survive the cap; the surviving set is re-sorted by path
   * for stable presentation. */
  const rankContext = (seeds: readonly string[]): string[] => {
    const seedSet = new Set(seeds);
    const touch = new Map<string, number>();
    for (const seed of seeds) {
      for (const n of adj.out.get(seed) ?? []) {
        if (!seedSet.has(n)) touch.set(n, (touch.get(n) ?? 0) + 1);
      }
      for (const n of adj.inc.get(seed) ?? []) {
        if (!seedSet.has(n)) touch.set(n, (touch.get(n) ?? 0) + 1);
      }
    }
    return [...touch.keys()].sort(
      (a, b) =>
        touch.get(b)! - touch.get(a)! ||
        Number(documented(b)) - Number(documented(a)) ||
        a.localeCompare(b),
    );
  };

  const finish = (
    id: string,
    kind: PlanningSliceKind,
    seedGaps: string[],
    areaIds: string[],
    areaTitles: string[],
  ): PlanningSlice => {
    const ranked = rankContext(seedGaps);
    const seedSet = new Set(seedGaps);

    /** Assemble the bounded evidence for a given context budget. */
    const assemble = (contextCount: number) => {
      const contextFiles = ranked.slice(0, contextCount).sort();
      const supplied = [...seedGaps, ...contextFiles];
      const suppliedSet = new Set(supplied);
      // Edge rank under the cap: seed↔seed edges are the workflow itself and
      // survive first, then seed↔context, then context-internal.
      const among = edgesAmong(supplied, edges);
      const seedRank = (e: ImportEdge) =>
        Number(seedSet.has(e.from)) + Number(seedSet.has(e.to));
      const keptEdges = [...among]
        .sort(
          (a, b) =>
            seedRank(b) - seedRank(a) ||
            a.from.localeCompare(b.from) ||
            a.to.localeCompare(b.to),
        )
        .slice(0, MAX_SLICE_EDGES)
        .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
      // Frontier: exactly one endpoint is a seed. Continuations whose far end
      // is invisible to this scout (outside supplied evidence) survive the
      // cap first — they are the ones nothing else records.
      const invisible = (e: ImportEdge) =>
        Number(!suppliedSet.has(e.from) || !suppliedSet.has(e.to));
      const frontierEdges = edges
        .filter((e) => seedSet.has(e.from) !== seedSet.has(e.to))
        .sort(
          (a, b) =>
            invisible(b) - invisible(a) ||
            a.from.localeCompare(b.from) ||
            a.to.localeCompare(b.to),
        )
        .slice(0, MAX_FRONTIER_EDGES)
        .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
      const nearbyPages = nearbyPagesFor(supplied, map);
      const areaContext = areaContextFor(areaIds, map);
      const localPages = [...areaContext, ...nearbyPages]
        .filter(
          (page, index, pages) =>
            pages.findIndex((candidate) => candidate.id === page.id) === index,
        )
        .slice(0, MAX_BRIEF_PAGES);
      const planningBrief = JSON.stringify({ pages: localPages });
      const evidenceChars = JSON.stringify({
        seedGaps,
        contextFiles,
        edges: keptEdges,
        planningBrief,
      }).length;
      return {
        contextFiles,
        keptEdges,
        frontierEdges,
        nearbyPages,
        areaContext,
        planningBrief,
        evidenceChars,
      };
    };

    // Shrink context (lowest-ranked connectors first) until the serialized
    // evidence fits the hard payload cap. Targets are already bounded by
    // subdivision, so this always terminates with seeds intact.
    let contextCount = Math.min(ranked.length, MAX_SLICE_CONTEXT_FILES);
    let parts = assemble(contextCount);
    while (parts.evidenceChars > MAX_SLICE_EVIDENCE_CHARS && contextCount > 0) {
      contextCount -= 1;
      parts = assemble(contextCount);
    }

    return {
      id,
      kind,
      seedGaps,
      contextFiles: parts.contextFiles,
      edges: parts.keptEdges,
      areaIds,
      areaTitles,
      nearbyPages: parts.nearbyPages,
      frontierEdges: parts.frontierEdges,
      areaContext: parts.areaContext,
      planningBrief: parts.planningBrief,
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
    const parts = subdivideSeeds(seeds, edges, adj);
    for (const part of parts) {
      // Micro-slice ids are content-derived (`/<first seed>`), never indexed,
      // so an unchanged micro-slice keeps its id when siblings change.
      const id = parts.length === 1 ? `area:${areaId}` : `area:${areaId}/${part[0]}`;
      slices.push(finish(id, "area", part, [areaId], [title]));
    }
  }

  /* Unmapped communities — connected components of orphan (no-overview) gaps,
     subdivided by the same bounds when a community is oversized. */
  for (const comp of connectedComponents(orphanGaps, edges)) {
    for (const part of subdivideSeeds(comp, edges, adj)) {
      slices.push(finish(`community:${part[0]}`, "area", part, [], ["Unmapped community"]));
    }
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
    const parts = subdivideSeeds(seeds, edges, adj);
    for (const part of parts) {
      const id =
        parts.length === 1 ? `boundary:${key}` : `boundary:${key}/${part[0]}`;
      slices.push(finish(id, "boundary", part, [x, y], titles));
    }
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
 * Round 1 (hard floor): seat one representative slice per gap-bearing Area —
 * the highest-degree micro-slice when an Area was subdivided — ordered by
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

  const progressOf = (s: PlanningSlice) => progress.get(s.areaIds[0]) ?? 0;

  // Round 1: the floor — at most ONE slice per gap-bearing Area, even when an
  // Area was subdivided into micro-slices (COD-107). The representative is the
  // highest-degree micro-slice (id asc on ties); leftover micro-slices stay
  // eligible in round 2, so every live gap remains reachable.
  const representativeByArea = new Map<string, PlanningSlice>();
  for (const s of slices) {
    if (s.kind !== "area" || s.areaIds.length !== 1) continue;
    const current = representativeByArea.get(s.areaIds[0]);
    if (
      !current ||
      s.priority.degree > current.priority.degree ||
      (s.priority.degree === current.priority.degree && s.id < current.id)
    ) {
      representativeByArea.set(s.areaIds[0], s);
    }
  }
  const floor = [...representativeByArea.values()].sort(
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

  // Round 2: greedy marginal gain over everything not yet seated — leftover
  // Area micro-slices, Unmapped communities, and Boundary slices alike.
  const seatedIds = new Set(selected.map((s) => s.id));
  const maxDegree = Math.max(1, ...slices.map((s) => s.priority.degree));
  const pool = slices.filter((s) => !seatedIds.has(s.id));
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
