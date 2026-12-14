/**
 * The Page graph (CONTEXT.md): every consumer of page→page link structure.
 *
 * One scan (`scanCrossLinks`) resolves every authored `<CrossLink>` through
 * `crosslinks.ts` — id-first with a title fallback — and everything
 * else is a projection of it:
 *
 *   - the reader's related-pages rail (`crossLinkEdges`)
 *   - the drift dashboard's graph health: dangling links (neither the bound id
 *     nor the title resolves — the reader's click goes nowhere) and orphans
 *     (no inbound link; the Overview is exempt as the root)
 *
 * Nodes come from the committed routing map (`index.json`); a page that has
 * never been stamped with an id (out-of-band authorship) isn't in the map and
 * so isn't a node — its outbound links still get dangling-checked, and the
 * next `ensurePageIds` run heals its absence, per the Routing map's cache
 * contract.
 *
 * Computed at view time from the pages on disk — the offline-artifact rationale
 * for materialising into the routing map doesn't apply to a
 * server-rendered human view.
 */

import { createHash } from "node:crypto";
import { LruMap, memoAsync } from "@/lib/util/memo";
import type { PageType } from "@/lib/wiki/page/schema";
import { type RoutingMap } from "@/lib/wiki/store/routing-map";
import { jaccard, overlapCoefficient, textTerms } from "@/lib/util/text-match";
import {
  buildCrossLinkResolverIndex,
  extractCrossLinkProps,
  resolveCrossLinkFromIndex,
  type CrossLinkResolverIndex,
} from "@/lib/wiki/store/crosslinks";
import { loadWikiPages, type LoadedPage } from "@/lib/wiki/store/wiki-pages";
import { loadWikiPagesCached, ensureRoutingMap } from "@/lib/wiki/store/wiki-index";

type GraphEdge = {
  /** Page id of the linking page. */
  source: string;
  /** Page id of the linked page. */
  target: string;
};

/** A cross-link neither its bound id nor its title could resolve. */
type UnresolvedLink = {
  fromId: string | null;
  fromSlug: string;
  fromTitle: string;
  /** The link's visible handle — the `page` title as written (or the dead
   *  bound id for a title-less tag). What the repair flows key on. */
  target: string;
};

type CrossLinkScan = {
  /** Resolved, id-keyed, directed, deduped; self-links dropped. */
  edges: GraphEdge[];
  /** Dangling links, in page order — the reader's click goes nowhere. */
  unresolved: UnresolvedLink[];
};

/** Process-local LRU for exact page-source + routing-map cross-link scans. */
const CROSS_LINK_SCAN_CACHE_MAX = 32;
const crossLinkScanCache = new LruMap<string, Promise<CrossLinkScan>>(CROSS_LINK_SCAN_CACHE_MAX);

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
  const hash = createHash("sha256").update(JSON.stringify({
    wikiDir,
    // `computeCrossLinkScan` only reads these ordered page fields. Keeping the
    // key to them avoids hashing large, irrelevant citation/reverse-index
    // payloads on every reader/drift call while preserving duplicate
    // first-match semantics and invalidating on any routing identity change.
    routingMap: map.pages.map((page) => [page.id, page.slug, page.title]),
  }));
  // Length-prefix the exact UTF-16 strings so a hit needn't allocate and
  // escape a second copy of the corpus. A body normally names a suffix of
  // source. An injected body can change independently, even at equal length.
  for (const { slug, source, id, frontmatter, body } of pages) {
    const suffix = body !== null && source.endsWith(body);
    hash.update(JSON.stringify([slug, id, frontmatter?.title ?? null, source.length, body?.length ?? null, suffix]));
    hash.update(source, "utf16le");
    if (body !== null && !suffix) hash.update(body, "utf16le");
  }
  return hash.digest("hex");
}

function computeCrossLinkScan(
  map: RoutingMap,
  loaded: readonly LoadedPage[],
  resolver: CrossLinkResolverIndex,
): CrossLinkScan {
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
      if (!sourceId || !nodeIds.has(sourceId)) continue;
      const targetId = resolved.id;
      if (targetId === sourceId) continue;
      const key = `${sourceId} ${targetId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ source: sourceId, target: targetId });
    }
  }
  return { edges, unresolved };
}

/**
 * The one `<CrossLink>` scan: resolve every tag in every page body
 * id-first with a title fallback, splitting the results into edges between
 * real map pages and unresolved (dangling) links. Every Page-graph consumer —
 * the related rail's `linked` signal (COD-18) and the drift dashboard's graph
 * health — projects from this scan, so they agree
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
  const scan = await memoAsync(crossLinkScanCache, key, () => {
    const resolver = buildCrossLinkResolverIndex(scanMap);
    return Promise.resolve().then(() => computeCrossLinkScan(scanMap, scanPages, resolver));
  });
  return cloneCrossLinkScan(scan);
}

/**
 * Just the resolved edges — the shape the reader's related-pages rail
 * consumes.
 */
export async function crossLinkEdges(
  wikiDir: string,
  map: RoutingMap,
  pages?: LoadedPage[],
): Promise<GraphEdge[]> {
  return (await scanCrossLinks(wikiDir, map, pages)).edges;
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

type DanglingLink = {
  fromId: string | null;
  fromSlug: string;
  fromTitle: string;
  /** The title the CrossLink points at, which no page carries. */
  target: string;
  /** Closest existing page to re-point at, or null when nothing is close. */
  suggestion: RepointSuggestion | null;
};

type OrphanPage = {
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

const titleTokens = (s: string): string[] => textTerms(s, { split: "ascii" });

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
    const score = exact ? 1 : 0.5 * jaccard(tSet, cSet) + 0.5 * overlapCoefficient(tSet, cSet);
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
 * id-first rule as the reader (`resolveCrossLinkFromIndex`), so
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
