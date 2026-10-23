/**
 * Page→page relatedness (ADR-0018, ADR-0019).
 *
 * Two signals: a direct cross-link, and **Adamic-Adar-weighted source overlap**
 * — two pages are related when they cite the same code, weighted so a rarely-
 * cited shared unit counts far more than a hub everything cites, then cosine-
 * normalized for citation breadth. Pure derivation over the routing map; no
 * generation.
 *
 * Overlap is **symbol-level** (ADR-0019): the shared atom is a *citation unit*
 * — a `path#symbol` for a symbol reference, a whole-`path` for a file
 * reference, or a `path#Lstart-end` for a line range. Units match
 * **hierarchically**: identical symbols match; a whole-file citation subsumes
 * every symbol/line unit of that file (the overview→detail relationship); line
 * ranges never match symbols. Adamic-Adar uses a unit's **effective degree** —
 * a symbol's commonness counts explicit citers *plus* whole-file citers of its
 * path — so matching and weighting agree.
 *
 * The cross-link signal lives in page bodies, not the routing map, so the
 * caller supplies it as a set of undirected pair keys (`linkedPairs`); the
 * graph data layer already extracts those edges. This keeps the module a pure
 * function of (map, linkedPairs) and trivially testable.
 *
 * The query→page `findRelated` in `find-related.ts` is a different thing (text
 * match against a free-text selection) and is untouched.
 */

import type { RoutingMap } from "@/lib/wiki/page/routing-map";

/** One related page with its explanation (results self-explain). */
export type RelatedPage = {
  pageId: string;
  /** Cosine-normalized Adamic-Adar overlap, ~[0,1]. */
  overlapScore: number;
  /**
   * The shared **citation units** that produced the score, strongest first —
   * `path#symbol`, whole-`path`, or `path#Lstart-end` (ADR-0019).
   */
  sharedUnits: string[];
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
   * Units whose effective degree exceeds this are treated as hubs and ignored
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

/**
 * The set of already-cross-linked page pairs, keyed by {@link pairKey}. Both
 * consumers of Page relatedness build this the same way from the authored edges;
 * they then apply *opposite* policies — the reader rail keeps linked pairs (a
 * link is a relatedness bonus), the graph's shared-citation layer excludes them
 * (it only adds "related but unlinked" kinship). Same set, two policies.
 */
export function linkedPairsFromEdges(
  edges: readonly { source: string; target: string }[],
): Set<string> {
  return new Set(edges.map((e) => pairKey(e.source, e.target)));
}

/** Adamic-Adar weight of a unit shared by `degree` pages: 1/ln(degree). */
function fileWeight(degree: number): number {
  // degree ≥ 2 for any *shared* unit (a 1-citer unit is never in an
  // intersection), so ln(degree) ≥ ln 2 > 0 — never divides by zero.
  return 1 / Math.log(degree);
}

/** The file path a `path#symbol` or `path#Lstart-end` unit lives in. */
function unitPath(unit: string): string {
  const i = unit.lastIndexOf("#");
  return i === -1 ? unit : unit.slice(0, i);
}

/** Set union size without allocating the union. */
function unionSize(a: ReadonlySet<string>, b?: ReadonlySet<string>): number {
  if (!b || b.size === 0) return a.size;
  let extra = 0;
  for (const x of b) if (!a.has(x)) extra++;
  return a.size + extra;
}

type PageUnits = { symbols: Set<string>; files: Set<string>; lines: Set<string> };

/** Internal: everything the scorers need, derived once from the map. */
type Index = {
  /** page id → its citation units, split by kind. */
  unitsByPage: Map<string, PageUnits>;
  /** page id → citation-unit count, for normalization. */
  breadth: Map<string, number>;
  /** `path#symbol` → pages citing it explicitly. */
  symbolCiters: Map<string, Set<string>>;
  /** `path#Lstart-end` → pages citing it explicitly. */
  lineCiters: Map<string, Set<string>>;
  /** file path → pages citing it as a whole file (`kind:"file"`). */
  fileWholeCiters: Map<string, Set<string>>;
  /** file path → pages citing *anything* in it (the routing map's `byFile`). */
  byFileAny: Map<string, Set<string>>;
};

function add(index: Map<string, Set<string>>, key: string, id: string): void {
  const set = index.get(key);
  if (set) set.add(id);
  else index.set(key, new Set([id]));
}

function buildIndex(map: RoutingMap): Index {
  const unitsByPage = new Map<string, PageUnits>();
  const breadth = new Map<string, number>();
  const lineCiters = new Map<string, Set<string>>();
  const fileWholeCiters = new Map<string, Set<string>>();

  // The symbol and whole-file reverse indexes are already materialized in the
  // routing map (`bySymbol`, `byFile` — CONTEXT.md "Reverse index"); read them
  // rather than re-derive. The finer `lineCiters` and `fileWholeCiters` are NOT
  // in the map (they'd bloat the committed artifact for this one consumer), so
  // those we build here from the per-page units — a deliberate extension of the
  // map's reverse index, not a competing copy of it.
  for (const p of map.pages) {
    const symbols = new Set(p.symbols ?? []);
    const files = new Set(p.files ?? []);
    const lines = new Set(p.lines ?? []);
    unitsByPage.set(p.id, { symbols, files, lines });
    breadth.set(p.id, symbols.size + files.size + lines.size);
    for (const l of lines) add(lineCiters, l, p.id);
    for (const f of files) add(fileWholeCiters, f, p.id);
  }

  const symbolCiters = citersFromIndex(map.bySymbol);
  const byFileAny = citersFromIndex(map.byFile);

  return { unitsByPage, breadth, symbolCiters, lineCiters, fileWholeCiters, byFileAny };
}

/** Rehydrate one of the routing map's materialized reverse indexes (unit → page
 *  ids, in slug order) into the Set form the scorer works with. */
function citersFromIndex(index: Record<string, string[]>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const [key, ids] of Object.entries(index)) {
    out.set(key, new Set(ids));
  }
  return out;
}

/** Effective degree of a unit: explicit citers plus whole-file citers of its path. */
function effectiveDegree(
  ix: Index,
  unit: string,
  kind: "symbol" | "file" | "lines",
): number {
  if (kind === "file") {
    // A file unit is shared only between whole-file citers; its rarity is how
    // many pages cite the whole file.
    return ix.fileWholeCiters.get(unit)?.size ?? 0;
  }
  const direct = (kind === "symbol" ? ix.symbolCiters : ix.lineCiters).get(unit);
  const whole = ix.fileWholeCiters.get(unitPath(unit));
  if (!direct) return whole?.size ?? 0;
  return unionSize(direct, whole);
}

/**
 * The shared citation units between two pages under hierarchical matching
 * (ADR-0019). A unit counts when *both* pages cover it: a page covers a symbol
 * (or line) unit if it cites it explicitly **or** cites that file as a whole;
 * a file unit is covered only by an explicit whole-file citation.
 */
function sharedUnitsOf(
  uP: PageUnits,
  uQ: PageUnits,
): { unit: string; kind: "symbol" | "file" | "lines" }[] {
  const out: { unit: string; kind: "symbol" | "file" | "lines" }[] = [];

  const covers = (u: PageUnits, unit: string, own: Set<string>) =>
    own.has(unit) || u.files.has(unitPath(unit));

  // Symbols: candidates are any symbol explicitly cited by either page.
  for (const s of new Set([...uP.symbols, ...uQ.symbols])) {
    if (covers(uP, s, uP.symbols) && covers(uQ, s, uQ.symbols)) {
      out.push({ unit: s, kind: "symbol" });
    }
  }
  // Whole files: both must cite the whole file (file↔symbol cases are symbols).
  for (const f of uP.files) {
    if (uQ.files.has(f)) out.push({ unit: f, kind: "file" });
  }
  // Lines: subsumed by a whole-file citation, never matched against symbols.
  for (const l of new Set([...uP.lines, ...uQ.lines])) {
    if (covers(uP, l, uP.lines) && covers(uQ, l, uQ.lines)) {
      out.push({ unit: l, kind: "lines" });
    }
  }
  return out;
}

/**
 * Score one pair by cosine-normalized AA overlap over shared citation units.
 * Returns the shared units (strongest first) and the score, or null if there's
 * no usable overlap. Pure given the prebuilt index.
 */
function scorePair(
  ix: Index,
  sourceId: string,
  candidateId: string,
  hubFileCap: number,
): { overlapScore: number; sharedUnits: string[] } | null {
  const uP = ix.unitsByPage.get(sourceId);
  const uQ = ix.unitsByPage.get(candidateId);
  if (!uP || !uQ) return null;

  const contributions: { unit: string; weight: number }[] = [];
  let overlapRaw = 0;
  for (const { unit, kind } of sharedUnitsOf(uP, uQ)) {
    const deg = effectiveDegree(ix, unit, kind);
    if (deg < 2 || deg > hubFileCap) continue; // unshared or hub — skip
    const w = fileWeight(deg);
    overlapRaw += w;
    contributions.push({ unit, weight: w });
  }
  if (contributions.length === 0) return null;

  const denom = Math.sqrt(
    (ix.breadth.get(sourceId) ?? 0) * (ix.breadth.get(candidateId) ?? 0),
  );
  if (denom === 0) return null;

  contributions.sort((x, y) => y.weight - x.weight || x.unit.localeCompare(y.unit));
  return {
    overlapScore: overlapRaw / denom,
    sharedUnits: contributions.map((c) => c.unit),
  };
}

/**
 * Candidate page ids for a source page: those co-citing one of its units, via
 * the reverse indexes — never an all-pairs scan. Symbol/line co-citers (and the
 * whole-file citers that subsume them) are always included; for the source's
 * own whole-file units, pages citing *anything* in that file are included
 * unless the file is a hub (above the cap), since those add O(n²) cost.
 */
function candidatesFor(ix: Index, sourceId: string, hubFileCap: number): Set<string> {
  const out = new Set<string>();
  const u = ix.unitsByPage.get(sourceId);
  if (!u) return out;

  const drain = (set?: Set<string>) => {
    if (set) for (const id of set) if (id !== sourceId) out.add(id);
  };

  for (const s of u.symbols) {
    drain(ix.symbolCiters.get(s));
    drain(ix.fileWholeCiters.get(unitPath(s)));
  }
  for (const l of u.lines) {
    drain(ix.lineCiters.get(l));
    drain(ix.fileWholeCiters.get(unitPath(l)));
  }
  for (const f of u.files) {
    drain(ix.fileWholeCiters.get(f)); // file↔file, always cheap
    const any = ix.byFileAny.get(f); // f subsumes others' symbols/lines in it
    if (any && any.size <= hubFileCap) drain(any);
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
  if (!ix.unitsByPage.has(pageId)) return [];

  const out: RelatedPage[] = [];
  for (const candidateId of candidatesFor(ix, pageId, hubFileCap)) {
    const scored = scorePair(ix, pageId, candidateId, hubFileCap);
    if (!scored || scored.overlapScore < minScore) continue;
    const linked = linkedPairs.has(pairKey(pageId, candidateId));
    out.push({
      pageId: candidateId,
      overlapScore: scored.overlapScore,
      sharedUnits: scored.sharedUnits,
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
  /** The shared citation units behind the edge, strongest first (ADR-0019). */
  sharedUnits: string[];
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
    const scored: { id: string; overlapScore: number; sharedUnits: string[] }[] = [];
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
      // symmetric — only sharedUnits ordering could differ, and the source-side
      // ordering is fine).
      if (!byKey.has(key)) {
        const [a, b] = sourceId < c.id ? [sourceId, c.id] : [c.id, sourceId];
        byKey.set(key, {
          source: a,
          target: b,
          overlapScore: c.overlapScore,
          sharedUnits: c.sharedUnits,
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
