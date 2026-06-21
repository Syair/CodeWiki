/**
 * Page→page relatedness (ADR-0018).
 *
 * Two signals: a direct cross-link, and **Adamic-Adar-weighted source overlap**
 * — two pages are related when they cite the same code, weighted so a rarely-
 * cited shared file counts far more than a hub file everything cites, then
 * cosine-normalized for citation breadth. Pure derivation over the routing map
 * (`references` + `byFile`); no schema change, no generation.
 *
 * The cross-link signal lives in page bodies, not the routing map, so the
 * caller supplies it as a set of undirected pair keys (`linkedPairs`); the
 * graph data layer already extracts those edges. This keeps the module a pure
 * function of (map, linkedPairs) and trivially testable.
 *
 * File-level in v1 — symbol-level overlap is deferred (COD-19) since it needs a
 * per-symbol reverse index. The query→page `findRelated` in `expand.ts` is a
 * different thing (text match against a free-text selection) and is untouched.
 */

import type { RoutingMap } from "@/lib/wiki/routing-map";

/** One related page with its explanation (ADR-0018: results self-explain). */
export type RelatedPage = {
  pageId: string;
  /** Cosine-normalized Adamic-Adar overlap, ~[0,1]. */
  overlapScore: number;
  /** The shared (non-hub) files that produced the score, strongest first. */
  sharedFiles: string[];
  /** Whether a cross-link joins the two pages (from `linkedPairs`). */
  linked: boolean;
  /** Blended rank: `overlapScore + linkBonus·linked`. */
  score: number;
};

export type RelevanceOpts = {
  /** Max results (relatedPages) / max edges per node (overlapEdges). */
  limit?: number;
  /** Minimum `overlapScore` for a pair to count. */
  minScore?: number;
  /**
   * Files cited by more than this many pages are treated as hubs and ignored
   * for overlap — they're near-noise and would add O(n²) candidate cost. AA
   * already down-weights them; this is the hard cutoff (ADR-0018).
   */
  hubFileCap?: number;
  /** Undirected cross-linked pair keys (see `pairKey`), for the `linked` signal. */
  linkedPairs?: ReadonlySet<string>;
  /** How much a direct cross-link adds to the blended `score`. */
  linkBonus?: number;
};

export const DEFAULT_LIMIT = 5;
export const DEFAULT_MIN_SCORE = 0.05;
export const DEFAULT_HUB_FILE_CAP = 25;
export const DEFAULT_LINK_BONUS = 1;

/** Order-independent key for an unordered pair of page ids. */
export function pairKey(a: string, b: string): string {
  return a < b ? `${a}\t${b}` : `${b}\t${a}`;
}

/** Adamic-Adar weight of a file shared by `degree` pages: 1/ln(degree). */
function fileWeight(degree: number): number {
  // degree ≥ 2 for any *shared* file (a 1-citer file is never in an
  // intersection), so ln(degree) ≥ ln 2 > 0 — never divides by zero.
  return 1 / Math.log(degree);
}

/** Internal: everything the scorers need, derived once from the map. */
type Index = {
  /** page id → its distinct cited file paths. */
  filesByPage: Map<string, string[]>;
  /** page id → citation breadth (count of cited files), for normalization. */
  breadth: Map<string, number>;
  /** file → number of pages citing it. */
  degree: Map<string, number>;
  /** file → citing page ids (the reverse index, as-is). */
  pagesByFile: Map<string, string[]>;
};

function buildIndex(map: RoutingMap): Index {
  const filesByPage = new Map<string, string[]>();
  const breadth = new Map<string, number>();
  for (const p of map.pages) {
    filesByPage.set(p.id, p.references);
    breadth.set(p.id, p.references.length);
  }
  const degree = new Map<string, number>();
  const pagesByFile = new Map<string, string[]>();
  for (const [file, ids] of Object.entries(map.byFile)) {
    degree.set(file, ids.length);
    pagesByFile.set(file, ids);
  }
  return { filesByPage, breadth, degree, pagesByFile };
}

/**
 * Score one ordered pair (source → candidate) by cosine-normalized AA overlap.
 * Returns the shared non-hub files (strongest first) and the score, or null if
 * there's no usable overlap. Pure given the prebuilt index.
 */
function scorePair(
  ix: Index,
  sourceId: string,
  candidateId: string,
  hubFileCap: number,
): { overlapScore: number; sharedFiles: string[] } | null {
  const aFiles = ix.filesByPage.get(sourceId);
  const bFiles = ix.filesByPage.get(candidateId);
  if (!aFiles || !bFiles) return null;
  const bSet = new Set(bFiles);

  const contributions: { file: string; weight: number }[] = [];
  let overlapRaw = 0;
  for (const f of aFiles) {
    if (!bSet.has(f)) continue;
    const deg = ix.degree.get(f) ?? 0;
    if (deg < 2 || deg > hubFileCap) continue; // unshared or hub — skip
    const w = fileWeight(deg);
    overlapRaw += w;
    contributions.push({ file: f, weight: w });
  }
  if (contributions.length === 0) return null;

  const denom = Math.sqrt(
    (ix.breadth.get(sourceId) ?? 0) * (ix.breadth.get(candidateId) ?? 0),
  );
  if (denom === 0) return null;

  contributions.sort((x, y) => y.weight - x.weight || x.file.localeCompare(y.file));
  return {
    overlapScore: overlapRaw / denom,
    sharedFiles: contributions.map((c) => c.file),
  };
}

/**
 * Candidate page ids for a source page: those co-citing one of its non-hub
 * files, via the reverse index — never an all-pairs scan (ADR-0018). Excludes
 * the source itself.
 */
function candidatesFor(ix: Index, sourceId: string, hubFileCap: number): Set<string> {
  const out = new Set<string>();
  for (const f of ix.filesByPage.get(sourceId) ?? []) {
    const deg = ix.degree.get(f) ?? 0;
    if (deg < 2 || deg > hubFileCap) continue;
    for (const id of ix.pagesByFile.get(f) ?? []) {
      if (id !== sourceId) out.add(id);
    }
  }
  return out;
}

/**
 * Top related pages to `pageId`, ranked by the blended `score` (overlap + link
 * bonus). Includes already-linked pages — this is the ranked-list/reader-rail
 * consumer, not the graph edge layer (which excludes them). Deterministic:
 * ties break by score, then page id.
 */
export function relatedPages(
  map: RoutingMap,
  pageId: string,
  opts: RelevanceOpts = {},
): RelatedPage[] {
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const minScore = opts.minScore ?? DEFAULT_MIN_SCORE;
  const hubFileCap = opts.hubFileCap ?? DEFAULT_HUB_FILE_CAP;
  const linkBonus = opts.linkBonus ?? DEFAULT_LINK_BONUS;
  const linkedPairs = opts.linkedPairs ?? new Set<string>();

  const ix = buildIndex(map);
  if (!ix.filesByPage.has(pageId)) return [];

  const out: RelatedPage[] = [];
  for (const candidateId of candidatesFor(ix, pageId, hubFileCap)) {
    const scored = scorePair(ix, pageId, candidateId, hubFileCap);
    if (!scored || scored.overlapScore < minScore) continue;
    const linked = linkedPairs.has(pairKey(pageId, candidateId));
    out.push({
      pageId: candidateId,
      overlapScore: scored.overlapScore,
      sharedFiles: scored.sharedFiles,
      linked,
      score: scored.overlapScore + (linked ? linkBonus : 0),
    });
  }
  out.sort((a, b) => b.score - a.score || a.pageId.localeCompare(b.pageId));
  return out.slice(0, limit);
}

/** One undirected shared-citation edge for the graph layer (COD-12). */
export type OverlapEdge = {
  source: string;
  target: string;
  overlapScore: number;
  sharedFiles: string[];
};

/**
 * The graph's shared-citation edge layer (ADR-0018, COD-12): each page's
 * top-`limit` overlaps above `minScore`, **excluding pairs already joined by a
 * cross-link** — so the layer surfaces only "related but unlinked" kinship that
 * complements the authored edges. Undirected and de-duplicated; an edge is kept
 * if it's in *either* endpoint's top-k (symmetrized kNN). Deterministic order.
 */
export function overlapEdges(map: RoutingMap, opts: RelevanceOpts = {}): OverlapEdge[] {
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const minScore = opts.minScore ?? DEFAULT_MIN_SCORE;
  const hubFileCap = opts.hubFileCap ?? DEFAULT_HUB_FILE_CAP;
  const linkedPairs = opts.linkedPairs ?? new Set<string>();

  const ix = buildIndex(map);
  const byKey = new Map<string, OverlapEdge>();

  for (const page of map.pages) {
    const sourceId = page.id;
    const scored: { id: string; overlapScore: number; sharedFiles: string[] }[] = [];
    for (const candidateId of candidatesFor(ix, sourceId, hubFileCap)) {
      if (linkedPairs.has(pairKey(sourceId, candidateId))) continue; // already linked
      const s = scorePair(ix, sourceId, candidateId, hubFileCap);
      if (!s || s.overlapScore < minScore) continue;
      scored.push({ id: candidateId, ...s });
    }
    scored.sort((a, b) => b.overlapScore - a.overlapScore || a.id.localeCompare(b.id));
    for (const c of scored.slice(0, limit)) {
      const key = pairKey(sourceId, c.id);
      // Symmetric kNN: a pair surfaced from either side is kept once. The first
      // sighting wins; the score is identical from both sides (overlap is
      // symmetric — only sharedFiles ordering could differ, and the source-side
      // ordering is fine).
      if (!byKey.has(key)) {
        const [a, b] = sourceId < c.id ? [sourceId, c.id] : [c.id, sourceId];
        byKey.set(key, {
          source: a,
          target: b,
          overlapScore: c.overlapScore,
          sharedFiles: c.sharedFiles,
        });
      }
    }
  }

  return [...byKey.values()].sort(
    (a, b) =>
      b.overlapScore - a.overlapScore ||
      a.source.localeCompare(b.source) ||
      a.target.localeCompare(b.target),
  );
}
