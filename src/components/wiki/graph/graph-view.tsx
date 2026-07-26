"use client";

/**
 * Knowledge graph view shell (ADR-0016/0017) — the renderer-agnostic side of
 * the boundary. Owns interaction state (selection, type filters, drift overlay,
 * search) and the controls/peek-card chrome; delegates drawing to GraphCanvas,
 * which is the only sigma-coupled piece and is loaded client-only (sigma needs
 * `window`).
 */

import { useEffect, useId, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Search,
  Activity,
  Loader2,
  X,
  ExternalLink,
  FileCode,
  Spline,
  Boxes,
} from "lucide-react";
import type { PageType } from "@/lib/wiki/schema";
import type { PageDriftSummary, RefStatus } from "@/lib/drift";
import type { CitedFile } from "@/lib/wiki/page-graph";
import {
  type GraphPayload,
  unpackGraphPayload,
} from "@/lib/wiki/graph-payload";
import {
  TYPE_COLOR,
  TYPE_ORDER,
  ORPHAN_RING,
  OVERLAP_EDGE_COLOR,
} from "./graph-theme";
import { PAGE_TYPE_LABEL } from "../vocab";
import { canonicalPageUrl } from "@/lib/wiki/page-url";
import { graphStateToQuery, type GraphViewState } from "./graph-url-state";

const GraphCanvas = dynamic(() => import("./graph-canvas"), {
  ssr: false,
  loading: () => (
    <div className="flex h-full w-full items-center justify-center text-sm text-muted-foreground">
      <Loader2 className="mr-2 size-4 animate-spin" /> Laying out graph…
    </div>
  ),
});

/** The per-page drift sweep, keyed by slug. Empty when the check itself fails. */
async function fetchDriftMap(): Promise<Record<string, RefStatus>> {
  try {
    // `no-cache`, so the route's ETag can answer 304 on an unchanged rollup.
    const res = await fetch("/api/drift?all=1", { cache: "no-cache" });
    if (!res.ok) return {};
    const body = (await res.json()) as { pages: PageDriftSummary[] };
    return Object.fromEntries(body.pages.map((p) => [p.slug, p.state]));
  } catch {
    return {};
  }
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
  const searchId = useId();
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

  // Drift overlay (COD-11): the existing per-page sweep, from the same endpoint
  // the sidebar dots use — no second drift path. An empty map on failure, since
  // the overlay degrades to "no rings" rather than an error.
  const ensureDrift = () => {
    if (driftBySlug || driftLoading) return;
    setDriftLoading(true);
    fetchDriftMap()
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
    fetchDriftMap().then((map) => {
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

      {/* Top-left: legend + type filters + counts */}
      <div className="pointer-events-auto absolute left-4 top-4 w-56 rounded-lg border border-border bg-background/90 p-3 text-xs shadow-sm backdrop-blur">
        <p className="mb-2 font-semibold uppercase tracking-wider text-[10px] text-muted-foreground">
          Page types
        </p>
        <ul className="space-y-1">
          {TYPE_ORDER.map((t) => {
            const on = visibleTypes.has(t);
            return (
              <li key={t}>
                <button
                  onClick={() => toggleType(t)}
                  className={`flex w-full items-center gap-2 rounded px-1 py-0.5 text-left transition-colors hover:bg-muted ${
                    on ? "" : "opacity-40"
                  }`}
                >
                  <span
                    className="size-2.5 shrink-0 rounded-full"
                    style={{ background: TYPE_COLOR[t] }}
                  />
                  <span className="flex-1">{PAGE_TYPE_LABEL[t]}</span>
                </button>
              </li>
            );
          })}
        </ul>
        <div className="mt-2 flex items-center gap-2 border-t border-border pt-2 text-[11px] text-muted-foreground">
          <span
            className="size-2.5 shrink-0 rounded-full ring-2"
            style={{ color: ORPHAN_RING, boxShadow: `0 0 0 2px ${ORPHAN_RING}` }}
          />
          <span>
            {unlinkedCount} unlinked page{unlinkedCount === 1 ? "" : "s"}
          </span>
        </div>
        <p className="mt-2 border-t border-border pt-2 text-[11px] text-muted-foreground">
          {data.nodes.length} pages · {data.edges.length} links
        </p>
      </div>

      {/* Top-right: search + drift toggle */}
      <div className="absolute right-4 top-4 flex w-64 flex-col gap-2">
        <div className="relative">
          <div className="flex items-center gap-2 rounded-md border border-border bg-background/90 px-2.5 py-1.5 text-xs shadow-sm backdrop-blur">
            <Search className="size-3.5 text-muted-foreground" aria-hidden="true" />
            {/* Hidden rather than absent: the magnifier and the placeholder are
                enough for a sighted user, but a placeholder is not an accessible
                name and disappears the moment anything is typed. */}
            <label htmlFor={searchId} className="sr-only">
              Find a page or file in the graph
            </label>
            <input
              id={searchId}
              name="graphQuery"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Find a page or file…"
              // Page titles and repo paths: nothing the browser has stored is a
              // sensible completion, and it must not offer the user's own data.
              autoComplete="off"
              spellCheck={false}
              className="w-full bg-transparent outline-none placeholder:text-muted-foreground"
            />
          </div>
          {(matches.length > 0 || fileMatches.length > 0) && (
            <ul className="absolute z-10 mt-1 w-full overflow-hidden rounded-md border border-border bg-popover shadow-md">
              {matches.map((n) => (
                <li key={n.id}>
                  <button
                    onClick={() => selectAndCenter(n.id)}
                    className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-muted"
                  >
                    <span
                      className="size-2 shrink-0 rounded-full"
                      style={{ background: TYPE_COLOR[n.type] }}
                    />
                    <span className="flex-1 truncate">{n.title}</span>
                  </button>
                </li>
              ))}
              {fileMatches.length > 0 && (
                <li className="border-t border-border px-2.5 pb-0.5 pt-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Code files
                </li>
              )}
              {fileMatches.map((f) => (
                <li key={f.path}>
                  <button
                    onClick={() => focusFile(f)}
                    className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-muted"
                    title={`${f.path} — cited by ${f.pageIds.length} page${f.pageIds.length === 1 ? "" : "s"}`}
                  >
                    <FileCode className="size-3 shrink-0 text-slate-500" />
                    <span className="flex-1 truncate">{f.path}</span>
                    <span className="shrink-0 text-[10px] text-muted-foreground">
                      {f.pageIds.length}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <button
          onClick={toggleDrift}
          className={`flex items-center justify-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs shadow-sm backdrop-blur transition-colors ${
            driftOn
              ? "border-primary bg-primary/10 font-medium text-foreground"
              : "border-border bg-background/90 text-muted-foreground hover:text-foreground"
          }`}
          title="Ring each page by drift state (stale/broken). Runs the freshness sweep on first use."
        >
          {driftLoading ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <Activity className="size-3.5" />
          )}
          {driftOn ? "Drift overlay on" : "Show drift"}
        </button>

        {/* Shared-citation overlap edges (COD-12) */}
        <button
          onClick={() => setShowOverlap((v) => !v)}
          disabled={data.overlapEdges.length === 0}
          className={`flex items-center justify-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs shadow-sm backdrop-blur transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
            showOverlap
              ? "border-primary bg-primary/10 font-medium text-foreground"
              : "border-border bg-background/90 text-muted-foreground hover:text-foreground"
          }`}
          title="Show shared-citation links: page pairs that cite the same code but aren't cross-linked."
        >
          <Spline className="size-3.5" style={showOverlap ? { color: OVERLAP_EDGE_COLOR } : undefined} />
          {showOverlap ? "Shared-citation on" : "Shared-citation links"}
          <span className="text-[10px]">{data.overlapEdges.length}</span>
        </button>

        {/* Louvain community hulls (COD-13) */}
        <button
          onClick={() => setShowHulls((v) => !v)}
          className={`flex items-center justify-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs shadow-sm backdrop-blur transition-colors ${
            showHulls
              ? "border-primary bg-primary/10 font-medium text-foreground"
              : "border-border bg-background/90 text-muted-foreground hover:text-foreground"
          }`}
          title="Shade clusters: communities detected over links + shared citations, drawn as background regions."
        >
          <Boxes className="size-3.5" />
          {showHulls ? "Clusters on" : "Show clusters"}
        </button>
      </div>

      {/* Peek card for the focused node */}
      {selected && (
        <div className="absolute bottom-4 left-4 w-72 rounded-lg border border-border bg-background/95 p-3 shadow-md backdrop-blur">
          <div className="flex items-start gap-2">
            <span
              className="mt-1 size-2.5 shrink-0 rounded-full"
              style={{ background: TYPE_COLOR[selected.type] }}
            />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{selected.title}</p>
              <p className="text-[11px] text-muted-foreground">
                {PAGE_TYPE_LABEL[selected.type]}
                {selected.isOrphan && " · unlinked"}
                {driftOn &&
                  driftBySlug &&
                  ` · ${driftBySlug[selected.slug] ?? "unknown"}`}
              </p>
            </div>
            <button
              onClick={() => setSelectedId(null)}
              className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
              aria-label="Close"
            >
              <X className="size-3.5" />
            </button>
          </div>

          <p className="mt-2 text-[11px] text-muted-foreground">
            {adjacency.inn.get(selected.id)?.size ?? 0} inbound ·{" "}
            {adjacency.out.get(selected.id)?.size ?? 0} outbound
          </p>

          <NeighborChips
            ids={[
              ...(adjacency.out.get(selected.id) ?? []),
              ...(adjacency.inn.get(selected.id) ?? []),
            ]}
            nodeById={nodeById}
            onPick={selectAndCenter}
          />

          {/* A link, not a button that pushes: this is the one control in the
              graph whose whole purpose is going somewhere, and the natural thing
              to do from an exploration view is open the page in a new tab while
              keeping the graph. A button gives up middle-click, Cmd-click, and
              "Copy link address" for nothing. */}
          <Link
            href={canonicalPageUrl(selected)}
            className="mt-2.5 flex w-full items-center justify-center gap-1.5 rounded-md bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            <ExternalLink className="size-3.5" aria-hidden="true" />
            Open page
          </Link>
          <p className="mt-1.5 text-center text-[10px] text-muted-foreground">
            Double-click a node to open it
          </p>
        </div>
      )}
    </div>
  );
}

function NeighborChips({
  ids,
  nodeById,
  onPick,
}: {
  ids: string[];
  nodeById: Map<string, { id: string; title: string; type: PageType }>;
  onPick: (id: string) => void;
}) {
  const unique = [...new Set(ids)].slice(0, 6);
  if (unique.length === 0) {
    return (
      <p className="mt-2 text-[11px] italic text-muted-foreground">
        No linked pages.
      </p>
    );
  }
  return (
    <div className="mt-2 flex flex-wrap gap-1">
      {unique.map((id) => {
        const n = nodeById.get(id);
        if (!n) return null;
        return (
          <button
            key={id}
            onClick={() => onPick(id)}
            className="flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-[11px] text-foreground/80 hover:bg-muted"
          >
            <span
              className="size-1.5 rounded-full"
              style={{ background: TYPE_COLOR[n.type] }}
            />
            <span className="max-w-[8rem] truncate">{n.title}</span>
          </button>
        );
      })}
    </div>
  );
}
