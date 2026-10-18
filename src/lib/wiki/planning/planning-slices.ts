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

import type { CoverageGap, AreaCoverage } from "@/lib/wiki/coverage/coverage";
import type { ImportEdge } from "@/lib/wiki/code-graph/imports";
import type { RoutingMap } from "@/lib/wiki/page/routing-map";
import { roleOf, type Role } from "@/lib/wiki/page/schema";
import { forestNavigator } from "@/lib/wiki/links/navigation-forest";
import { nearbyPageOf, type NearbyPage } from "@/lib/wiki/links/nearby-page";

export { nearbyPageOf } from "@/lib/wiki/links/nearby-page";
export type { NearbyPage } from "@/lib/wiki/links/nearby-page";

export type PlanningSliceKind = "area" | "boundary";

export type PlanningEdgeIndex = {
  edges: ImportEdge[];
  out: Map<string, Set<string>>;
  inc: Map<string, Set<string>>;
  incident: Map<string, ImportEdge[]>;
  ordinal: Map<ImportEdge, number>;
  observer?: PlanningEdgeIndexObserver;
};

export type PlanningEdgeIndexObserver = {
  onIndexEdge?: () => void;
  onCandidateEdge?: () => void;
  onGlobalSort?: () => void;
  onAssemble?: () => void;
};

/** Normalize once so every slice sees the same deterministic edge order. */
export function buildPlanningEdgeIndex(
  edges: readonly ImportEdge[],
  observer?: PlanningEdgeIndexObserver,
): PlanningEdgeIndex {
  const normalized = edges.map((edge) => ({ ...edge }));
  normalized.sort(
    (a, b) =>
      a.from.localeCompare(b.from) ||
      a.to.localeCompare(b.to),
  );
  observer?.onGlobalSort?.();
  const out = new Map<string, Set<string>>();
  const inc = new Map<string, Set<string>>();
  const incident = new Map<string, ImportEdge[]>();
  const ordinal = new Map<ImportEdge, number>();
  normalized.forEach((edge, index) => {
    observer?.onIndexEdge?.();
    ordinal.set(edge, index);
    (out.get(edge.from) ?? out.set(edge.from, new Set()).get(edge.from)!).add(edge.to);
    (inc.get(edge.to) ?? inc.set(edge.to, new Set()).get(edge.to)!).add(edge.from);
    (incident.get(edge.from) ?? incident.set(edge.from, []).get(edge.from)!).push(edge);
    if (edge.to !== edge.from) {
      (incident.get(edge.to) ?? incident.set(edge.to, []).get(edge.to)!).push(edge);
    }
  });
  return { edges: normalized, out, inc, incident, ordinal, observer };
}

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
/** Max Areas a slice may cross. Mechanical slices carry at most two (one per
 * `area` slice, an Area pair per `boundary` slice), but a frontier Flow group
 * (ADR-0046) unions the source Areas of every entry it joins — bounded
 * here so slice evidence and the ScoutResult schema stay small. */
export const MAX_SLICE_AREAS = 8;
/** Max retained frontier edges (workflow continuations leaving the slice). */
export const MAX_FRONTIER_EDGES = 40;
/** Max wiki pages serialized into the local Planning Brief. */
const MAX_BRIEF_PAGES = 24;
/** Max Area/ancestor pages retained as the structural part of local context. */
const MAX_BRIEF_AREA_PAGES = 8;
/** Max nearby Pages retained in a slice's reusable scout evidence. */
export const MAX_NEARBY_PAGES = 24;
/** Ceiling on the serialized evidence payload (seeds + context + edges +
 * brief) — ~8k tokens at 4 chars/token, well inside every Agent's window. */
export const MAX_SLICE_EVIDENCE_CHARS = 32_000;
/** Conservative mixed-text estimate used whenever a character budget is
 * translated to a token budget. Source paths and prose are intentionally
 * budgeted at four characters per token rather than relying on a provider
 * tokenizer that differs between Agent adapters. */
export const SCOUT_CHARS_PER_TOKEN = 4;
/** Total prompt budget, including fixed instructions and all slice evidence. */
export const MAX_SCOUT_PROMPT_CHARS = MAX_SLICE_EVIDENCE_CHARS;
export const MAX_SCOUT_PROMPT_TOKENS = Math.floor(
  MAX_SCOUT_PROMPT_CHARS / SCOUT_CHARS_PER_TOKEN,
);
/** Headroom reserved for fixed scout instructions, targets, and edge lists. */
const SCOUT_PROMPT_HEADROOM_CHARS = 12_000;
/** Total Area/nearby/brief evidence budget before it enters a prompt/cache. */
export const MAX_SCOUT_EVIDENCE_CHARS =
  MAX_SCOUT_PROMPT_CHARS - SCOUT_PROMPT_HEADROOM_CHARS;
export const MAX_SCOUT_EVIDENCE_TOKENS = Math.floor(
  MAX_SCOUT_EVIDENCE_CHARS / SCOUT_CHARS_PER_TOKEN,
);
/** Total on-disk ScoutResult budget. Oversized results are not cached. */
export const MAX_SCOUT_CACHE_CHARS = MAX_SLICE_EVIDENCE_CHARS;
export const MAX_SCOUT_CACHE_TOKENS = Math.floor(
  MAX_SCOUT_CACHE_CHARS / SCOUT_CHARS_PER_TOKEN,
);

/** Check both sides of the shared mixed-text budget contract. */
export function withinScoutBudget(
  value: string,
  maxChars: number,
  maxTokens: number,
): boolean {
  return (
    value.length <= maxChars &&
    Math.ceil(value.length / SCOUT_CHARS_PER_TOKEN) <= maxTokens
  );
}

/**
 * The evidence fields shared by the scout prompt, evidence hash, and result
 * cache. Keeping this bound in one place prevents a prompt from seeing one
 * view of the local wiki while the cache fingerprints or persists another.
 */
export type ScoutSliceEvidence = {
  nearbyPages: NearbyPage[];
  areaContext: NearbyPage[];
  planningBrief?: string;
};

/** Canonical serialization used for the evidence-size invariant and hashing. */
export function serializeScoutSliceEvidence(evidence: ScoutSliceEvidence): string {
  return JSON.stringify({
    areaContext: evidence.areaContext,
    nearbyPages: evidence.nearbyPages,
    planningBrief: evidence.planningBrief,
  });
}

/** Max characters retained for each user-authored page field in scout evidence. */
export const MAX_SCOUT_PAGE_FIELD_CHARS = 256;

/** Shorten one field deterministically; this is safe inside JSON string values. */
function boundScoutText(value: string | undefined, maxChars: number): string | undefined {
  if (value === undefined) return undefined;
  if (value.length <= maxChars) return value;
  if (maxChars <= 1) return value.slice(0, maxChars);
  return `${value.slice(0, maxChars - 1)}…`;
}

/**
 * Apply the shared cardinality/character bounds at every Agent-facing seam.
 * `buildPlanningSlices` already returns bounded fields, but callers such as
 * tests and scout-ahead can construct a PlanningSlice directly; normalizing
 * here keeps those paths subject to the same prompt/cache contract.
 */
export function boundScoutSliceEvidence(input: {
  nearbyPages: readonly NearbyPage[];
  areaContext?: readonly NearbyPage[];
  planningBrief?: string;
}): ScoutSliceEvidence {
  // `areaContextFor` supplies current Area → ancestor order. Preserve that
  // caller order so a cardinality reduction never drops the current Area in
  // favour of a lexically earlier ancestor; boundary areaIds are stable.
  const rawArea = [...(input.areaContext ?? [])].slice(0, MAX_BRIEF_AREA_PAGES);
  const rawNearby = input.nearbyPages.slice(0, MAX_NEARBY_PAGES);
  const hasBrief = input.planningBrief !== undefined;

  const normalizePage = (page: NearbyPage, fieldChars: number): NearbyPage => ({
    id: boundScoutText(page.id, fieldChars) ?? "",
    title: boundScoutText(page.title, fieldChars) ?? "",
    type: page.type,
    role: page.role,
    parent: boundScoutText(page.parent ?? undefined, fieldChars) ?? null,
    purpose: boundScoutText(page.purpose, fieldChars) ?? "",
  });

  const build = (fieldChars: number, areaLimit: number, nearbyLimit: number): ScoutSliceEvidence => {
    const areaEntries = rawArea
      .slice(0, areaLimit)
      .map((page) => ({ sourceId: page.id, page: normalizePage(page, fieldChars) }));
    const nearbyEntries = rawNearby
      .slice(0, nearbyLimit)
      .map((page) => ({ sourceId: page.id, page: normalizePage(page, fieldChars) }));
    const areaContext = areaEntries.map(({ page }) => page);
    const nearbyPages = nearbyEntries.map(({ page }) => page);
    const pages = [...areaEntries, ...nearbyEntries]
      .filter(
        (entry, index, all) =>
          all.findIndex((candidate) => candidate.sourceId === entry.sourceId) === index,
      )
      .map(({ page }) => page)
      .slice(0, MAX_BRIEF_PAGES);
    return {
      areaContext,
      nearbyPages,
      planningBrief: hasBrief || pages.length > 0 ? JSON.stringify({ pages }) : undefined,
    };
  };

  let fieldChars = MAX_SCOUT_PAGE_FIELD_CHARS;
  let areaLimit = rawArea.length;
  let nearbyLimit = rawNearby.length;
  let evidence = build(fieldChars, areaLimit, nearbyLimit);
  while (
    !withinScoutBudget(
      serializeScoutSliceEvidence(evidence),
      MAX_SCOUT_EVIDENCE_CHARS,
      MAX_SCOUT_EVIDENCE_TOKENS,
    )
  ) {
    if (fieldChars > 32) {
      fieldChars = Math.max(32, Math.floor(fieldChars / 2));
    } else if (nearbyLimit > 1) {
      nearbyLimit = Math.max(1, Math.floor(nearbyLimit / 2));
    } else if (areaLimit > 1) {
      areaLimit = 1;
    } else {
      // At this point the bounded page set is tiny. One final field reduction
      // guarantees termination while retaining the current Area/ancestor
      // representative whenever one was supplied.
      fieldChars = 8;
      nearbyLimit = Math.min(nearbyLimit, 1);
      areaLimit = Math.min(areaLimit, 1);
    }
    evidence = build(fieldChars, areaLimit, nearbyLimit);
    if (fieldChars === 8 && nearbyLimit <= 1 && areaLimit <= 1) break;
  }

  // The loop's minimum page fields are small enough for this final shape; the
  // explicit serialization check documents the invariant used by prompt and
  // cache callers and protects future edits from accidentally reintroducing
  // an unbounded planningBrief fragment.
  if (serializeScoutSliceEvidence(evidence).length <= MAX_SCOUT_EVIDENCE_CHARS) return evidence;
  return build(1, Math.min(areaLimit, 1), Math.min(nearbyLimit, 1));
}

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
  /** Area overview ids crossed — one for `area`, an Area pair for a mechanical
   * `boundary`, up to {@link MAX_SLICE_AREAS} for a frontier Flow group.
   * Empty for an Unmapped community. */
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
/** One-hop neighbours (both directions) of a seed set, seeds excluded, sorted. */
function oneHopContext(
  seeds: readonly string[],
  adj: Pick<PlanningEdgeIndex, "out" | "inc">,
): string[] {
  const seedSet = new Set(seeds);
  const ctx = new Set<string>();
  for (const s of seeds) {
    for (const n of adj.out.get(s) ?? []) if (!seedSet.has(n)) ctx.add(n);
    for (const n of adj.inc.get(s) ?? []) if (!seedSet.has(n)) ctx.add(n);
  }
  return [...ctx].sort();
}

function incidentEdges(
  files: readonly string[],
  index: PlanningEdgeIndex,
): ImportEdge[] {
  const candidates = new Set<ImportEdge>();
  for (const file of files) {
    for (const edge of index.incident.get(file) ?? []) {
      index.observer?.onCandidateEdge?.();
      candidates.add(edge);
    }
  }
  return [...candidates].sort((a, b) => index.ordinal.get(a)! - index.ordinal.get(b)!);
}

/** Edges with both endpoints inside a supplied file set, in a stable order. */
function edgesAmong(files: readonly string[], index: PlanningEdgeIndex): ImportEdge[] {
  const set = new Set(files);
  return incidentEdges(files, index)
    .filter((e) => set.has(e.from) && set.has(e.to));
}

/** Structural roles outrank leaf pages only after source-overlap relevance. */
function nearbyRoleRank(role: Role): number {
  return role === "area" ? 2 : role === "category" ? 1 : 0;
}

/**
 * Nearby existing pages from the reverse index over the supplied files.
 *
 * Relevance is deterministic and source-grounded: pages citing more target
 * (seed) files rank first, then pages citing more total supplied files
 * (targets + local connectors), then structural Area/Category pages, title,
 * and finally id. The final id tie-break means a hot file cited by thousands
 * of Pages cannot make output order depend on reverse-index insertion order.
 * The cardinality cap is applied after ranking, before any prompt/cache path.
 */
function nearbyPagesFor(
  seedFiles: readonly string[],
  contextFiles: readonly string[],
  map: RoutingMap,
): NearbyPage[] {
  const pageById = new Map(map.pages.map((p) => [p.id, p]));
  const seedSet = new Set(seedFiles);
  const files = [...new Set([...seedFiles, ...contextFiles])];
  const hits = new Map<string, { seedFiles: number; totalFiles: number }>();
  for (const file of files) {
    // A malformed reverse index can repeat a page id; one citation per file
    // is the relevance unit, so duplicates must not inflate a page's score.
    for (const id of new Set(map.byFile[file] ?? [])) {
      if (!pageById.has(id)) continue;
      const score = hits.get(id) ?? { seedFiles: 0, totalFiles: 0 };
      score.totalFiles += 1;
      if (seedSet.has(file)) score.seedFiles += 1;
      hits.set(id, score);
    }
  }

  return [...hits.entries()]
    .map(([id, score]) => ({ page: pageById.get(id)!, score }))
    .sort(
      (a, b) =>
        b.score.seedFiles - a.score.seedFiles ||
        b.score.totalFiles - a.score.totalFiles ||
        nearbyRoleRank(roleOf(b.page)) - nearbyRoleRank(roleOf(a.page)) ||
        a.page.title.localeCompare(b.page.title) ||
        a.page.id.localeCompare(b.page.id),
    )
    .slice(0, MAX_NEARBY_PAGES)
    .map(({ page }) => nearbyPageOf(page));
}

/**
 * Each Area, then its ancestors nearest first, deduplicated across Areas. The
 * walk is the shared bounded one (COD-199), so a self-parented Area or an
 * Area → Category → Area loop yields its chain once instead of hanging the
 * scout, and a dangling parent ends the chain.
 */
function areaContextFor(areaIds: readonly string[], map: RoutingMap): NearbyPage[] {
  const forest = forestNavigator(map.pages);
  const pages: NearbyPage[] = [];
  const seen = new Set<string>();
  for (const areaId of areaIds) {
    const area = forest.node(areaId);
    if (!area) continue;
    for (const page of [area, ...forest.ancestors(areaId)]) {
      if (seen.has(page.id)) continue;
      seen.add(page.id);
      pages.push(nearbyPageOf(page));
    }
  }
  return pages;
}

/** Connected components among a set of files, using only edges internal to it. */
function connectedComponents(
  files: readonly string[],
  index: PlanningEdgeIndex,
): string[][] {
  const inSet = new Set(files);
  const adj = new Map<string, Set<string>>();
  for (const f of files) adj.set(f, new Set());
  for (const f of files) {
    for (const e of index.incident.get(f) ?? []) {
      index.observer?.onCandidateEdge?.();
      const other = e.from === f ? e.to : e.from;
      if (inSet.has(other)) adj.get(f)!.add(other);
    }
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
  index: PlanningEdgeIndex,
): string[][] {
  if (seeds.length <= MAX_SLICE_TARGETS) return [[...seeds]];

  const seedSet = new Set(seeds);
  const union = [...seeds, ...oneHopContext(seeds, index)];
  const units = connectedComponents(union, index)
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
  observer?: PlanningEdgeIndexObserver;
}): PlanningSlice[] {
  const { gaps, map } = input;
  const index = buildPlanningEdgeIndex(input.edges, input.observer);
  const { areaByFile, titleById } = areaMembership(map);
  const adj = index;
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
    const assembleUncached = (contextCount: number) => {
      index.observer?.onAssemble?.();
      const contextFiles = ranked.slice(0, contextCount).sort();
      const supplied = [...seedGaps, ...contextFiles];
      const suppliedSet = new Set(supplied);
      // Edge rank under the cap: seed↔seed edges are the workflow itself and
      // survive first, then seed↔context, then context-internal.
      const among = edgesAmong(supplied, index);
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
      const frontierEdges = incidentEdges(seedGaps, index)
        .filter((e) => seedSet.has(e.from) !== seedSet.has(e.to))
        .sort(
          (a, b) =>
            invisible(b) - invisible(a) ||
            a.from.localeCompare(b.from) ||
            a.to.localeCompare(b.to),
        )
        .slice(0, MAX_FRONTIER_EDGES)
        .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
      const nearbyPages = nearbyPagesFor(seedGaps, contextFiles, map);
      const areaContext = areaContextFor(areaIds, map);
      const boundedEvidence = boundScoutSliceEvidence({
        nearbyPages,
        areaContext,
      });
      const evidenceChars = JSON.stringify({
        seedGaps,
        contextFiles,
        edges: keptEdges,
        planningBrief: boundedEvidence.planningBrief,
      }).length;
      return {
        contextFiles,
        keptEdges,
        frontierEdges,
        nearbyPages: boundedEvidence.nearbyPages,
        areaContext: boundedEvidence.areaContext,
        planningBrief: boundedEvidence.planningBrief,
        evidenceChars,
      };
    };
    const assemblies = new Map<number, ReturnType<typeof assembleUncached>>();
    const assemble = (contextCount: number) => {
      const cached = assemblies.get(contextCount);
      if (cached) return cached;
      const result = assembleUncached(contextCount);
      assemblies.set(contextCount, result);
      return result;
    };

    // Shrink context (lowest-ranked connectors first) until the serialized
    // evidence fits the hard payload cap. Targets are already bounded by
    // subdivision, so this always terminates with seeds intact.
    let low = 0;
    let high = Math.min(ranked.length, MAX_SLICE_CONTEXT_FILES);
    let best = assemble(high);
    const initial = best;
    if (initial.evidenceChars <= MAX_SLICE_EVIDENCE_CHARS) {
      best = initial;
    } else {
      high -= 1;
      for (let attempts = 0; attempts < 5 && low <= high; attempts++) {
        const mid = Math.floor((low + high) / 2);
        const candidate = assemble(mid);
        if (candidate.evidenceChars <= MAX_SLICE_EVIDENCE_CHARS) {
          best = candidate;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
    }
    const parts = best;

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
    const parts = subdivideSeeds(seeds, index);
    for (const part of parts) {
      // Micro-slice ids are content-derived (`/<first seed>`), never indexed,
      // so an unchanged micro-slice keeps its id when siblings change.
      const id = parts.length === 1 ? `area:${areaId}` : `area:${areaId}/${part[0]}`;
      slices.push(finish(id, "area", part, [areaId], [title]));
    }
  }

  /* Unmapped communities — connected components of orphan (no-overview) gaps,
     subdivided by the same bounds when a community is oversized. */
  for (const comp of connectedComponents(orphanGaps, index)) {
    for (const part of subdivideSeeds(comp, index)) {
      slices.push(finish(`community:${part[0]}`, "area", part, [], ["Unmapped community"]));
    }
  }

  /* Mechanical Boundary slices — one per Area pair joined by a cross-Area import
     edge whose endpoints include at least one gap. Seeds are the gap endpoints. */
  const gapSet = new Set(gaps.map((g) => g.path));
  const boundarySeeds = new Map<string, Set<string>>();
  const boundaryAreas = new Map<string, [string, string]>();
  for (const gap of gapSet) {
    for (const e of index.incident.get(gap) ?? []) {
      index.observer?.onCandidateEdge?.();
      const a = areaByFile.get(e.from);
      const b = areaByFile.get(e.to);
      if (!a || !b || a === b) continue; // both must be claimed, and cross an Area
      const [x, y] = a < b ? [a, b] : [b, a];
      const key = `${x}|${y}`;
      const seeds = boundarySeeds.get(key) ?? boundarySeeds.set(key, new Set()).get(key)!;
      if (gapSet.has(e.from)) seeds.add(e.from);
      if (gapSet.has(e.to)) seeds.add(e.to);
      boundaryAreas.set(key, [x, y]);
    }
  }
  for (const key of [...boundarySeeds.keys()].sort()) {
    const [x, y] = boundaryAreas.get(key)!;
    const seeds = [...boundarySeeds.get(key)!].sort();
    const titles = [titleById.get(x) ?? x, titleById.get(y) ?? y];
    const parts = subdivideSeeds(seeds, index);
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
