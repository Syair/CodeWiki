/**
 * Data layer for the knowledge graph view (ADR-0016, ADR-0017).
 *
 * Renderer-independent: it produces a plain `{ nodes, edges }` graph that the
 * sigma `GraphCanvas` consumes, so the renderer choice stays swappable. Nodes
 * come from the committed routing map (`index.json`); edges are authored
 * cross-links resolved to immutable page *ids* (ADR-0016 keeps the graph
 * page-centric — code is never a node) via `crosslinks.ts`, the same id-based
 * resolver the reader uses. v1 draws cross-links only; the shared-citation
 * layer is gated on the source-overlap project (COD-12).
 *
 * Computed at view time from the pages on disk — the offline-artifact rationale
 * for materialising into the routing map (ADR-0013) doesn't apply to a
 * server-rendered human view (ADR-0016).
 */

import type { PageType } from "@/lib/wiki/schema";
import { type RoutingMap } from "@/lib/wiki/routing-map";
import { extractCrossLinkProps, resolveCrossLink } from "@/lib/wiki/crosslinks";
import { loadWikiPages, type LoadedPage } from "@/lib/wiki/wiki-pages";
import { loadWikiPagesCached, ensureRoutingMap } from "@/lib/wiki/wiki-index";
import { overlapEdges, pairKey, type OverlapEdge } from "@/lib/wiki/relevance";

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

/**
 * Scan every page body for `<CrossLink>` tags and resolve them to id-keyed,
 * directed, deduped edges (source page id → target page id). Self-links and
 * unresolvable (dangling) links are dropped, and both endpoints are guaranteed
 * to be real pages in `map`. Shared by the graph data layer (for nodes/orphans)
 * and the reader's related-pages rail (for the `linked` signal, COD-18) so the
 * two agree on what "cross-linked" means.
 */
export async function crossLinkEdges(
  wikiDir: string,
  map: RoutingMap,
  pages?: LoadedPage[],
): Promise<GraphEdge[]> {
  const loaded = pages ?? (await loadWikiPages(wikiDir));
  const nodeIds = new Set(map.pages.map((p) => p.id));
  const seen = new Set<string>();
  const edges: GraphEdge[] = [];

  for (const page of loaded) {
    const sourceId = page.id;
    if (!sourceId || page.body === null || !nodeIds.has(sourceId)) continue;

    for (const props of extractCrossLinkProps(page.body)) {
      const resolved = resolveCrossLink(props, map);
      if (!resolved) continue; // dangling — no node to point at
      const targetId = resolved.id;
      if (targetId === sourceId) continue; // self-link
      const key = `${sourceId} ${targetId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ source: sourceId, target: targetId });
    }
  }
  return edges;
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
  const linkedPairs = new Set(edges.map((e) => pairKey(e.source, e.target)));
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
