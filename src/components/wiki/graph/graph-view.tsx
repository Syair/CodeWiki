"use client";

/**
 * Knowledge graph view shell (ADR-0016/0017) — the renderer-agnostic side of
 * the boundary. Owns interaction state (selection, type filters, drift overlay,
 * search) and the URL that state is mirrored into; delegates drawing to
 * GraphCanvas, which is the only sigma-coupled piece and is loaded client-only
 * (sigma needs `window`), and the chrome to the legend / controls / peek-card
 * siblings.
 */

import { useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { FileCode, Loader2, X } from "lucide-react";
import type { PageType } from "@/lib/wiki/page/schema";
import type { RefStatus } from "@/lib/drift/check";
import type { CitedFile } from "@/lib/wiki/reader/page-graph";
import {
  type GraphPayload,
  unpackGraphPayload,
} from "@/lib/wiki/reader/graph-payload";
import { TYPE_ORDER } from "./graph-theme";
import { canonicalPageUrl } from "@/lib/wiki/page/page-url";
import { graphStateToQuery, type GraphViewState } from "./graph-url-state";
import { readDriftRollup } from "@/lib/wiki/freshness/drift-client";
import { GraphLegend } from "./graph-legend";
import { GraphControls } from "./graph-controls";
import { GraphPeekCard } from "./graph-peek-card";

const GraphCanvas = dynamic(() => import("./graph-canvas"), {
  ssr: false,
  loading: () => (
    <div className="flex h-full w-full items-center justify-center text-sm text-muted-foreground">
      <Loader2 className="mr-2 size-4 animate-spin" /> Laying out graph…
    </div>
  ),
});

/**
 * The drift overlay's map: the one rollup read the sidebar dots use too, so
 * the overlay adds no second drift request. A failure is an empty map, not an
 * error: the layer degrades to "no rings", and an exploration view has
 * nothing useful to say about why the rollup could not be computed.
 */
async function readDriftMap(): Promise<Record<string, RefStatus>> {
  const result = await readDriftRollup();
  return result.ok ? result.data : {};
}

export function GraphView({
  data: payload,
  initialView,
}: {
  data: GraphPayload;
  /**
   * The view this render starts from, parsed off the URL by the route (AUD-012).
   * Server-supplied on purpose — deriving it from `window.location` here would
   * mean the server rendered an unfiltered graph and the client a filtered one.
   */
  initialView: GraphViewState;
}) {
  const data = useMemo(() => unpackGraphPayload(payload), [payload]);
  const router = useRouter();
  const initial = initialView;
  const currentSlug = initialView.focus;

  const nodeById = useMemo(
    () => new Map(data.nodes.map((n) => [n.id, n])),
    [data.nodes],
  );
  const idBySlug = useMemo(
    () => new Map(data.nodes.map((n) => [n.slug, n.id])),
    [data.nodes],
  );
  // Adjacency (undirected) + directed in/out, by node id.
  const adjacency = useMemo(() => {
    const out = new Map<string, Set<string>>();
    const inn = new Map<string, Set<string>>();
    for (const n of data.nodes) {
      out.set(n.id, new Set());
      inn.set(n.id, new Set());
    }
    for (const e of data.edges) {
      out.get(e.source)?.add(e.target);
      inn.get(e.target)?.add(e.source);
    }
    return { out, inn };
  }, [data.nodes, data.edges]);

  const unlinkedCount = useMemo(
    () => data.nodes.filter((n) => n.isOrphan).length,
    [data.nodes],
  );

  // "You are here": focus the page we arrived from (if any) on first render.
  const [selectedId, setSelectedId] = useState<string | null>(
    () => (currentSlug ? idBySlug.get(currentSlug) ?? null : null),
  );
  const [centerSignal, setCenterSignal] = useState(() => (currentSlug ? 1 : 0));
  const [visibleTypes, setVisibleTypes] = useState<Set<PageType>>(
    () => new Set(initial.types ?? TYPE_ORDER),
  );
  const [query, setQuery] = useState(initial.query);
  const [driftOn, setDriftOn] = useState(initial.drift);
  const [driftBySlug, setDriftBySlug] = useState<Record<string, RefStatus> | null>(
    null,
  );
  // True from the start when the URL arrived with the overlay on: the effect
  // below is already fetching, and this keeps that out of an effect body.
  const [driftLoading, setDriftLoading] = useState(initial.drift);
  // Code neighborhood (COD-14): the focused file, or null for the page graph.
  const [focusedFile, setFocusedFile] = useState<CitedFile | null>(
    () => data.files.find((f) => f.path === initial.file) ?? null,
  );
  // Density layers: shared-citation overlap edges (COD-12) and Louvain hulls (COD-13).
  const [showOverlap, setShowOverlap] = useState(initial.overlap);
  const [showHulls, setShowHulls] = useState(initial.hulls);

  // Push the view back into the URL (AUD-012), so the graph someone has narrowed
  // down can be linked, bookmarked, and reloaded.
  //
  // `history.replaceState`, not `router.replace`: this route is force-dynamic and
  // rebuilds the whole page graph server-side, so a router navigation per
  // keystroke would refetch it. And `replace` rather than `push` because Back
  // should leave the graph, not step backwards through filter toggles.
  const urlQuery = graphStateToQuery(
    {
      focus: selectedId ? nodeById.get(selectedId)?.slug ?? null : null,
      file: focusedFile?.path ?? null,
      query,
      types: visibleTypes.size === TYPE_ORDER.length ? null : [...visibleTypes],
      drift: driftOn,
      overlap: showOverlap,
      hulls: showHulls,
    },
    TYPE_ORDER,
  );
  useEffect(() => {
    const next = `${window.location.pathname}${urlQuery === "" ? "" : `?${urlQuery}`}`;
    if (next !== `${window.location.pathname}${window.location.search}`) {
      window.history.replaceState(null, "", next);
    }
  }, [urlQuery]);

  // Drift overlay (COD-11): the sweep is only run when the layer is first
  // asked for, and an empty map on failure degrades to "no rings".
  const ensureDrift = () => {
    if (driftBySlug || driftLoading) return;
    setDriftLoading(true);
    readDriftMap()
      .then(setDriftBySlug)
      .finally(() => setDriftLoading(false));
  };

  const toggleDrift = () => {
    const next = !driftOn;
    setDriftOn(next);
    if (next) ensureDrift();
  };

  // A shared `?drift=1` link (AUD-012) arrives with the overlay already on and
  // nothing to draw — the sweep is normally fetched by the toggle that turned it
  // on. `driftLoading` is seeded true for exactly this case, so nothing has to
  // set state synchronously here.
  useEffect(() => {
    if (!initial.drift) return;
    let cancelled = false;
    readDriftMap().then((map) => {
      if (cancelled) return;
      setDriftBySlug(map);
      setDriftLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [initial.drift]);

  const toggleType = (t: PageType) =>
    setVisibleTypes((prev) => {
      const next = new Set(prev);
      if (next.has(t)) next.delete(t);
      else next.add(t);
      return next;
    });

  const selectAndCenter = (id: string) => {
    setSelectedId(id);
    setCenterSignal((s) => s + 1);
    setQuery("");
  };

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return data.nodes
      .filter((n) => n.title.toLowerCase().includes(q))
      .slice(0, 6);
  }, [query, data.nodes]);

  // File matches for the code neighborhood (COD-14).
  const fileMatches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return data.files
      .filter((f) => f.path.toLowerCase().includes(q))
      .slice(0, 5);
  }, [query, data.files]);

  const focusFile = (f: CitedFile) => {
    setFocusedFile(f);
    setSelectedId(null);
    setQuery("");
  };

  const selected = selectedId ? nodeById.get(selectedId) : null;

  if (data.nodes.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
        <p className="text-sm font-medium">No pages to graph yet</p>
        <p className="max-w-xs text-xs text-muted-foreground">
          Generate some wiki pages (Plan pages, or New page) and they&apos;ll
          appear here as a force-directed graph.
        </p>
      </div>
    );
  }

  return (
    <div className="relative h-full w-full overflow-hidden">
      <GraphCanvas
        data={data}
        selectedId={selectedId}
        visibleTypes={visibleTypes}
        driftBySlug={driftOn ? driftBySlug : null}
        showOverlap={showOverlap}
        showHulls={showHulls}
        focusedFile={focusedFile}
        centerSignal={centerSignal}
        onSelectNode={setSelectedId}
        onOpenNode={(slug) => {
          const id = idBySlug.get(slug);
          const node = id ? nodeById.get(id) : null;
          if (node) router.push(canonicalPageUrl(node));
        }}
      />

      {/* Code-neighborhood banner (COD-14) */}
      {focusedFile && (
        <div className="absolute left-1/2 top-4 flex -translate-x-1/2 items-center gap-2 rounded-md border border-border bg-background/95 px-3 py-1.5 text-xs shadow-sm backdrop-blur">
          <FileCode className="size-3.5 text-slate-500" />
          <span className="text-muted-foreground">Pages citing</span>
          <span className="font-medium" title={focusedFile.path}>
            {focusedFile.path.split("/").pop()}
          </span>
          <span className="text-muted-foreground">
            ({focusedFile.pageIds.length})
          </span>
          <button
            onClick={() => setFocusedFile(null)}
            className="ml-1 rounded p-0.5 text-muted-foreground hover:text-foreground"
            aria-label="Exit code neighborhood"
          >
            <X className="size-3.5" />
          </button>
        </div>
      )}

      <GraphLegend
        visibleTypes={visibleTypes}
        onToggleType={toggleType}
        unlinkedCount={unlinkedCount}
        nodeCount={data.nodes.length}
        edgeCount={data.edges.length}
      />

      <GraphControls
        query={query}
        onQueryChange={setQuery}
        matches={matches}
        fileMatches={fileMatches}
        onPickNode={selectAndCenter}
        onPickFile={focusFile}
        driftOn={driftOn}
        driftLoading={driftLoading}
        onToggleDrift={toggleDrift}
        overlapCount={data.overlapEdges.length}
        showOverlap={showOverlap}
        onToggleOverlap={() => setShowOverlap((v) => !v)}
        showHulls={showHulls}
        onToggleHulls={() => setShowHulls((v) => !v)}
      />

      {selected && (
        <GraphPeekCard
          node={selected}
          inbound={adjacency.inn.get(selected.id)?.size ?? 0}
          outbound={adjacency.out.get(selected.id)?.size ?? 0}
          neighborIds={[
            ...(adjacency.out.get(selected.id) ?? []),
            ...(adjacency.inn.get(selected.id) ?? []),
          ]}
          nodeById={nodeById}
          driftState={
            driftOn && driftBySlug
              ? driftBySlug[selected.slug] ?? "unknown"
              : null
          }
          onPick={selectAndCenter}
          onClose={() => setSelectedId(null)}
        />
      )}
    </div>
  );
}
