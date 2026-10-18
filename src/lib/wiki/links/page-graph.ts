/**
 * The Page graph (CONTEXT.md): every consumer of page→page link structure.
 *
 * One scan (`scanCrossLinks`) resolves every authored `<CrossLink>` through
 * `crosslinks.ts` — id-first with a title fallback (ADR-0013) — and everything
 * else is a projection of it:
 *
 *   - the knowledge graph view's `{ nodes, edges }` (ADR-0016, ADR-0017),
 *     renderer-independent so the sigma `GraphCanvas` stays swappable
 *   - the drift dashboard's graph health: dangling links (neither the bound id
 *     nor the title resolves — the reader's click goes nowhere) and orphans
 *     (no inbound link; the Overview is exempt as the root)
 *
 * Nodes come from the committed routing map (`index.json`); a page that has
 * never been stamped with an id (out-of-band authorship) isn't in the map and
 * so isn't a node — its outbound links still get dangling-checked, and the
 * next `ensurePageIds` run heals its absence, per ADR-0013's cache contract.
 *
 * Computed at view time from the pages on disk — the offline-artifact rationale
 * for materialising into the routing map (ADR-0013) doesn't apply to a
 * server-rendered human view (ADR-0016).
 */

import { createHash } from "node:crypto";
import type { PageType } from "@/lib/wiki/page/schema";
import { type RoutingMap } from "@/lib/wiki/page/routing-map";
import {
  buildCrossLinkResolverIndex,
  extractCrossLinkProps,
  resolveCrossLinkFromIndex,
  type CrossLinkResolverIndex,
} from "./crosslinks";
import { loadWikiPages, type LoadedPage } from "@/lib/wiki/page/wiki-pages";
import { loadWikiPagesCached, ensureRoutingMap } from "@/lib/wiki/page/wiki-index";
import {
  overlapEdges,
  linkedPairsFromEdges,
  type OverlapEdge,
} from "./relevance";

export type GraphNode = {
  /** Immutable page id (ADR-0013) — the node key edges resolve against. */
  id: string;
  slug: string;
  title: string;
  type: PageType;
  /** Forest parent id, or null for a root. */
  parent: string | null;
  /**
   * No inbound cross-link and not the Overview — unreachable by graph
   * navigation (CONTEXT.md "orphan"). Highlighted in the view.
   */
  isOrphan: boolean;
};

export type GraphEdge = {
  /** Page id of the linking page. */
  source: string;
  /** Page id of the linked page. */
  target: string;
};

/**
 * A code file cited by ≥1 page, with the ids of the pages that cite it — the
 * reverse index (routing map `byFile`). Powers the on-demand **code
 * neighborhood** (COD-14): focusing a file reveals it as a transient node
 * linked to its citing pages. Code is never part of the global graph
 * (ADR-0016); it surfaces only when a file is focused.
 */
export type CitedFile = {
  path: string;
  pageIds: string[];
};

export type PageGraphData = {
  nodes: GraphNode[];
  edges: GraphEdge[];
  files: CitedFile[];
  /**
   * Shared-citation edges (ADR-0018, COD-12): page pairs that cite the same
   * code but are *not* cross-linked. A separate, toggleable layer — surfaces
   * "related but unlinked" kinship that complements the authored `edges`.
   */
  overlapEdges: OverlapEdge[];
};

/** A cross-link neither its bound id nor its title could resolve. */
export type UnresolvedLink = {
  fromId: string | null;
  fromSlug: string;
  fromTitle: string;
  /** The link's visible handle — the `page` title as written (or the dead
   *  bound id for a title-less tag). What the repair flows key on. */
  target: string;
};

export type CrossLinkScan = {
  /** Resolved, id-keyed, directed, deduped; self-links dropped. */
  edges: GraphEdge[];
  /** Dangling links, in page order — the reader's click goes nowhere. */
  unresolved: UnresolvedLink[];
};

/** Process-local LRU for exact page-source + routing-map cross-link scans. */
export const CROSS_LINK_SCAN_CACHE_MAX = 32;
type CrossLinkScanCacheEntry = { promise: Promise<CrossLinkScan> };
const crossLinkScanCache = new Map<string, CrossLinkScanCacheEntry>();
let crossLinkScanComputeCount = 0;

function cloneCrossLinkScan(scan: CrossLinkScan): CrossLinkScan {
  return {
    edges: scan.edges.map((edge) => ({ ...edge })),
    unresolved: scan.unresolved.map((link) => ({ ...link })),
  };
}

/** Exact identity of every input that can affect a scan; optional map
 * fingerprints and unrelated reverse-index metadata are deliberately ignored. */
function crossLinkScanKey(
  wikiDir: string,
  map: RoutingMap,
  pages: readonly LoadedPage[],
): string {
  const material = JSON.stringify({
    wikiDir,
    // `computeCrossLinkScan` only reads these ordered page fields. Keeping the
    // key to them avoids hashing large, irrelevant citation/reverse-index
    // payloads on every reader/graph/drift call while preserving duplicate
    // first-match semantics and invalidating on any routing identity change.
    routingMap: map.pages.map((page) => [page.id, page.slug, page.title]),
    pages: pages.map((page) => [
      page.slug,
      page.source,
      // Injected callers normally derive these from `source`, but include the
      // parsed read projection too so a test/tool that edits a LoadedPage body
      // or identity without rewriting source cannot receive a stale result.
      page.id,
      page.frontmatter?.title ?? null,
      page.body,
    ]),
  });
  return createHash("sha256").update(material).digest("hex");
}

function cacheCrossLinkScan(key: string, entry: CrossLinkScanCacheEntry): void {
  crossLinkScanCache.delete(key);
  crossLinkScanCache.set(key, entry);
  while (crossLinkScanCache.size > CROSS_LINK_SCAN_CACHE_MAX) {
    const oldest = crossLinkScanCache.keys().next().value;
    if (oldest === undefined) break;
    crossLinkScanCache.delete(oldest);
  }
}

/** Test/diagnostic hook for deterministic cache and invalidation assertions. */
export function _clearCrossLinkScanCache(): void {
  crossLinkScanCache.clear();
  crossLinkScanComputeCount = 0;
}

/** Read-only diagnostic used to prove in-flight/cache reuse in tests. */
export function _getCrossLinkScanComputeCount(): number {
  return crossLinkScanComputeCount;
}

/** Read-only cache-size hook for the bounded-LRU test. */
export function _getCrossLinkScanCacheSize(): number {
  return crossLinkScanCache.size;
}

function computeCrossLinkScan(
  map: RoutingMap,
  loaded: readonly LoadedPage[],
  resolver: CrossLinkResolverIndex,
): CrossLinkScan {
  crossLinkScanComputeCount++;
  const nodeIds = new Set(map.pages.map((p) => p.id));
  const seen = new Set<string>();
  const edges: GraphEdge[] = [];
  const unresolved: UnresolvedLink[] = [];

  for (const page of loaded) {
    if (!page.frontmatter || page.body === null) continue;

    for (const props of extractCrossLinkProps(page.body)) {
      const resolved = resolveCrossLinkFromIndex(props, resolver);
      if (!resolved) {
        const target = props.page ?? props.id;
        if (target) {
          unresolved.push({
            fromId: page.id,
            fromSlug: page.slug,
            fromTitle: page.frontmatter.title,
            target,
          });
        }
        continue;
      }
      const sourceId = page.id;
      if (!sourceId || !nodeIds.has(sourceId)) continue; // source isn't a node
      const targetId = resolved.id;
      if (targetId === sourceId) continue; // self-link
      const key = `${sourceId} ${targetId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ source: sourceId, target: targetId });
    }
  }
  return { edges, unresolved };
}

/**
 * The one `<CrossLink>` scan (ADR-0013): resolve every tag in every page body
 * id-first with a title fallback, splitting the results into edges between
 * real map pages and unresolved (dangling) links. Every Page-graph consumer —
 * the knowledge graph view, the related rail's `linked` signal (COD-18), and
 * the drift dashboard's graph health — projects from this scan, so they agree
 * on what "cross-linked" and "dangling" mean.
 *
 * Edges need both endpoints in `map`; dangling detection covers every
 * parseable page, id-stamped or not.
 */
export async function scanCrossLinks(
  wikiDir: string,
  map: RoutingMap,
  pages?: LoadedPage[],
): Promise<CrossLinkScan> {
  const loaded = pages ?? (await loadWikiPages(wikiDir));
  // Snapshot the exact read projections before any asynchronous work. A
  // caller may reuse and mutate an injected array while an identical scan is
  // in flight; computing from this snapshot keeps the key and result honest.
  const scanMap: RoutingMap = {
    ...map,
    pages: map.pages.map((page) => ({ ...page })),
  };
  const scanPages: LoadedPage[] = loaded.map((page) => ({
    slug: page.slug,
    source: page.source,
    frontmatter: page.frontmatter ? { ...page.frontmatter } : null,
    body: page.body,
    id: page.id,
  }));
  const key = crossLinkScanKey(wikiDir, scanMap, scanPages);
  const cached = crossLinkScanCache.get(key);
  if (cached) {
    crossLinkScanCache.delete(key);
    crossLinkScanCache.set(key, cached);
    return cloneCrossLinkScan(await cached.promise);
  }

  const resolver = buildCrossLinkResolverIndex(scanMap);
  const promise = Promise.resolve().then(() =>
    computeCrossLinkScan(scanMap, scanPages, resolver),
  );
  const entry: CrossLinkScanCacheEntry = { promise };
  cacheCrossLinkScan(key, entry);
  promise.catch(() => {
    if (crossLinkScanCache.get(key) === entry) crossLinkScanCache.delete(key);
  });
  return cloneCrossLinkScan(await promise);
}

/**
 * Just the resolved edges — the shape the graph data layer and the reader's
 * related-pages rail consume.
 */
export async function crossLinkEdges(
  wikiDir: string,
  map: RoutingMap,
  pages?: LoadedPage[],
): Promise<GraphEdge[]> {
  return (await scanCrossLinks(wikiDir, map, pages)).edges;
}

/**
 * Build the page-centric graph for the view. Reads nodes from the routing map
 * (rebuilding it once if it hasn't been generated yet) and resolves every
 * `<CrossLink>` to a target page id. Self-links and duplicate edges are
 * dropped; unresolvable (dangling) links are skipped — they can't be drawn
 * since the target isn't a node. Orphans are pages with no inbound edge,
 * excluding the Overview.
 */
export async function buildPageGraphData(wikiDir: string): Promise<PageGraphData> {
  // One page read + one map materialization, shared across this render (COD-47).
  // The map is fully rebuildable from the pages (ADR-0013); ensureRoutingMap
  // builds it once if it was never generated.
  const [pages, map] = await Promise.all([
    loadWikiPagesCached(wikiDir),
    ensureRoutingMap(wikiDir),
  ]);

  const nodes: GraphNode[] = map.pages.map((p) => ({
    id: p.id,
    slug: p.slug,
    title: p.title,
    type: p.type,
    parent: p.parent,
    isOrphan: false,
  }));
  const nodeIds = new Set(nodes.map((n) => n.id));
  const slugById = new Map(nodes.map((n) => [n.id, n.slug]));

  const edges = await crossLinkEdges(wikiDir, map, pages);
  const inbound = new Map<string, number>(nodes.map((n) => [n.id, 0]));
  for (const e of edges) {
    inbound.set(e.target, (inbound.get(e.target) ?? 0) + 1);
  }

  for (const node of nodes) {
    node.isOrphan = node.type !== "overview" && (inbound.get(node.id) ?? 0) === 0;
  }

  // Reverse index → cited files (COD-14). Only files cited by a real node, with
  // citing page ids restricted to nodes present in the graph. Sorted for
  // determinism (path, then citing ids by slug).
  const files: CitedFile[] = Object.entries(map.byFile)
    .map(([path, ids]) => ({
      path,
      pageIds: ids
        .filter((id) => nodeIds.has(id))
        .sort((a, b) =>
          (slugById.get(a) ?? "").localeCompare(slugById.get(b) ?? ""),
        ),
    }))
    .filter((f) => f.pageIds.length > 0)
    .sort((a, b) => a.path.localeCompare(b.path));

  // Shared-citation layer (ADR-0018): exclude pairs already cross-linked, so it
  // only adds "related but unlinked" kinship on top of the authored edges.
  const linkedPairs = linkedPairsFromEdges(edges);
  const overlap = overlapEdges(map, { linkedPairs });

  // Stable order so the rendered graph (and any snapshot) is deterministic.
  nodes.sort((a, b) => a.slug.localeCompare(b.slug));
  edges.sort((a, b) =>
    a.source === b.source
      ? (slugById.get(a.target) ?? "").localeCompare(slugById.get(b.target) ?? "")
      : (slugById.get(a.source) ?? "").localeCompare(slugById.get(b.source) ?? ""),
  );

  return { nodes, edges, files, overlapEdges: overlap };
}

/**
 * A closest existing page to re-point a dangling link at. `confident` means the
 * titles differ only in case/punctuation/whitespace (a safe one-click + bulk
 * fix); a non-confident suggestion is a looser token match to review.
 */
export type RepointSuggestion = {
  id: string;
  title: string;
  slug: string;
  confident: boolean;
};

export type DanglingLink = {
  fromId: string | null;
  fromSlug: string;
  fromTitle: string;
  /** The title the CrossLink points at, which no page carries. */
  target: string;
  /** Closest existing page to re-point at, or null when nothing is close. */
  suggestion: RepointSuggestion | null;
};

export type OrphanPage = {
  id: string;
  slug: string;
  title: string;
  type: PageType;
};

export type GraphHealth = {
  dangling: DanglingLink[];
  orphans: OrphanPage[];
};

/** Min blended token score for a non-exact title to count as a suggestion. */
const REPOINT_CLOSE_BAR = 0.4;

const titleTokens = (s: string): string[] =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

/**
 * Find the existing page a dangling `target` title most likely meant, by
 * comparing normalized tokens. A normalized-exact match (case/punctuation only)
 * is `confident`; a strong-but-inexact token match is offered to review. Pure
 * and deterministic — ties break toward the shorter title.
 */
export function suggestRepoint(
  target: string,
  candidates: { id: string; title: string; slug: string }[],
): RepointSuggestion | null {
  const tNorm = titleTokens(target);
  const tStr = tNorm.join(" ");
  const tSet = new Set(tNorm);
  if (tSet.size === 0) return null;

  let best: {
    id: string;
    title: string;
    slug: string;
    score: number;
    exact: boolean;
  } | null = null;
  for (const c of candidates) {
    if (c.title === target) continue;
    const cTok = titleTokens(c.title);
    if (cTok.length === 0) continue;
    const cSet = new Set(cTok);
    const exact = cTok.join(" ") === tStr;
    let inter = 0;
    for (const x of tSet) if (cSet.has(x)) inter++;
    const jaccard = inter / (tSet.size + cSet.size - inter);
    const containment = inter / Math.min(tSet.size, cSet.size);
    const score = exact ? 1 : 0.5 * jaccard + 0.5 * containment;
    if (
      !best ||
      score > best.score ||
      (score === best.score && c.title.length < best.title.length)
    ) {
      best = { id: c.id, title: c.title, slug: c.slug, score, exact };
    }
  }
  if (!best) return null;
  if (best.exact) {
    return { id: best.id, title: best.title, slug: best.slug, confident: true };
  }
  if (best.score >= REPOINT_CLOSE_BAR)
    return { id: best.id, title: best.title, slug: best.slug, confident: false };
  return null;
}

/**
 * Page-graph integrity for the drift dashboard. Like drift, computed from the
 * pages on disk at view time; nothing is stored. Resolution is the same
 * id-first rule as the knowledge graph and the reader (`resolveCrossLink`), so
 * "dangling" means the reader's click actually goes nowhere — a bound link
 * whose target was merely retitled resolves by id and is healthy.
 */
export async function checkPageGraph(wikiDir: string): Promise<GraphHealth> {
  // One page read + one map materialization, shared across this render
  // (COD-47) — the drift page computes drift and graph health side by side.
  const [pages, map] = await Promise.all([
    loadWikiPagesCached(wikiDir),
    ensureRoutingMap(wikiDir),
  ]);
  const { edges, unresolved } = await scanCrossLinks(wikiDir, map, pages);

  // One suggestion per distinct target — the work is identical across edges
  // sharing a target, and the dangling list repeats targets heavily.
  const candidates = map.pages.map((p) => ({ id: p.id, title: p.title, slug: p.slug }));
  const suggestionByTarget = new Map<string, RepointSuggestion | null>();
  const dangling: DanglingLink[] = unresolved.map((u) => {
    if (!suggestionByTarget.has(u.target)) {
      suggestionByTarget.set(u.target, suggestRepoint(u.target, candidates));
    }
    return { ...u, suggestion: suggestionByTarget.get(u.target) ?? null };
  });

  const linked = new Set(edges.map((e) => e.target));
  const orphans: OrphanPage[] = map.pages
    .filter((p) => p.type !== "overview" && !linked.has(p.id))
    .map(({ id, slug, title, type }) => ({ id, slug, title, type }));

  return { dangling, orphans };
}
