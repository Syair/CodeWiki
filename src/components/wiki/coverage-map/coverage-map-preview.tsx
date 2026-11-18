"use client";

/**
 * The Coverage Map surface: a drill-down through one bounded level at a time.
 *
 * The server decides what a level contains; this owns the trail through them
 * (history, back, breadcrumb), the in-level filters, and the zoom transition
 * that makes "open" read as descending rather than as a page swap. Drawing is
 * `coverage-map-canvas`, the flanking panels are `coverage-map-panels`, and the
 * tier palette is `TIER_STYLE` in `vocab.ts`.
 */

import {
  ArrowLeft,
  ChevronRight,
  Gauge,
  Layers3,
  LoaderCircle,
  Map as MapIcon,
  Rows3,
  Search,
} from "lucide-react";
import { startTransition, useMemo, useRef, useState } from "react";
import { readCoverageMapLevel } from "@/lib/wiki/coverage/coverage-map-client";
import type { CoverageMapNode, CoverageMapTier, CoverageMapView } from "@/lib/wiki/coverage/coverage-map";
import { MapCanvas } from "./coverage-map-canvas";
import { FileInspector, Stat } from "./coverage-map-panels";
import { TIER_ORDER, TIER_STYLE as TIER } from "../vocab";
import { Link } from "@/components/wiki/project-link";

type TierFilter = CoverageMapTier | "all";
type TransitionPhase = "idle" | "out" | "in";

/** The zoom-out beat before a new level lands, so the swap reads as motion. */
function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

const OPEN_FAILED = "Couldn't open this map level.";

export function CoverageMapPreview({ initialView }: { initialView: CoverageMapView }) {
  const [view, setView] = useState(initialView);
  const [history, setHistory] = useState<CoverageMapView[]>([]);
  const [phase, setPhase] = useState<TransitionPhase>("idle");
  const [busy, setBusy] = useState(false);
  const [pendingTitle, setPendingTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [tierFilter, setTierFilter] = useState<TierFilter>("all");
  const [selectedFile, setSelectedFile] = useState<CoverageMapNode | null>(null);
  const requestRef = useRef<AbortController | null>(null);

  const visibleNodes = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return view.nodes.filter((node) => {
      if (tierFilter !== "all" && node.counts[tierFilter] === 0) return false;
      if (!needle) return true;
      return `${node.title} ${node.subtitle} ${node.path ?? ""}`.toLowerCase().includes(needle);
    });
  }, [query, tierFilter, view.nodes]);
  const visibleIds = useMemo(() => new Set(visibleNodes.map((node) => node.id)), [visibleNodes]);
  const visibleEdges = useMemo(
    () => view.edges.filter((edge) => visibleIds.has(edge.source) && visibleIds.has(edge.target)),
    [view.edges, visibleIds],
  );

  /**
   * Install a level: rewrite the trail, reset the in-level view, then let the
   * zoom settle. Trail and level move in one transition — a render with the new
   * level but the old trail would show the level twice in the breadcrumb. The
   * busy flag clears in that same transition: cleared ahead of it, the map read
   * as ready while it still held the previous level, and a click there
   * reopened that level with its expired snapshot token.
   */
  const settleLevel = (
    next: CoverageMapView,
    trailAfter: (items: CoverageMapView[]) => CoverageMapView[],
  ) => {
    startTransition(() => {
      setHistory(trailAfter);
      setView(next);
      setSelectedFile(null);
      setQuery("");
      setTierFilter("all");
      setPhase("in");
      setBusy(false);
    });
    window.requestAnimationFrame(() =>
      window.requestAnimationFrame(() => setPhase("idle")),
    );
  };

  const openNode = async (node: CoverageMapNode) => {
    if (!node.navigable) {
      setSelectedFile(node);
      return;
    }
    if (busy) return;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setBusy(true);
    setError(null);
    setPendingTitle(node.title);
    setPhase("out");
    const [result] = await Promise.all([
      readCoverageMapLevel(
        { node: node.id, snapshot: view.snapshotToken },
        controller.signal,
      ),
      wait(280),
    ]);
    // A superseded request has already been replaced by the next one; it must
    // neither report an error nor clear the spinner the live request owns.
    if (controller.signal.aborted) return;
    if (result.ok) {
      settleLevel(result.data, (items) => [...items, view]);
    } else {
      setError(result.status === undefined ? OPEN_FAILED : result.error);
      setPhase("idle");
      setBusy(false);
    }
  };

  const restoreHistory = async (index: number) => {
    if (busy || index < 0 || index >= history.length) return;
    setBusy(true);
    setPendingTitle(history[index].title);
    setPhase("out");
    await wait(190);
    settleLevel(history[index], (items) => items.slice(0, index));
  };

  const trail = [...history, view];
  const rootTotals = initialView.totals;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-muted/20">
      <header className="shrink-0 border-b border-border bg-background px-5 py-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
              <Gauge className="size-3.5" />
              wiki-wide coverage
            </div>
            <h1 className="mt-1 text-2xl font-semibold">Coverage Map</h1>
          </div>
          <div className="flex items-center rounded-lg border border-border bg-muted/40 p-0.5 text-xs">
            <Link href="/wiki/coverage" className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-muted-foreground hover:text-foreground">
              <Rows3 className="size-3.5" /> List
            </Link>
            <span className="flex items-center gap-1.5 rounded-md bg-background px-3 py-1.5 font-medium shadow-sm">
              <MapIcon className="size-3.5" /> Map
            </span>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          {TIER_ORDER.map((tier) => (
            <Stat
              key={tier}
              tier={tier}
              count={rootTotals[tier]}
              total={rootTotals.files}
            />
          ))}
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        <section className="flex min-w-0 flex-1 flex-col">
          <div className="flex flex-wrap items-center gap-3 border-b border-border bg-background px-4 py-2.5">
            {history.length > 0 ? (
              <button
                type="button"
                onClick={() => void restoreHistory(history.length - 1)}
                className="rounded-md border border-border p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                aria-label="Back one map level"
              >
                <ArrowLeft className="size-3.5" />
              </button>
            ) : null}
            <nav aria-label="Coverage Map levels" className="flex min-w-0 items-center gap-1 text-xs">
              {trail.map((item, index) => (
                <span key={`${item.focusId ?? "root"}:${index}`} className="flex min-w-0 items-center gap-1">
                  {index > 0 ? <ChevronRight className="size-3 shrink-0 text-muted-foreground" /> : null}
                  {index < trail.length - 1 ? (
                    <button
                      type="button"
                      onClick={() => void restoreHistory(index)}
                      className="max-w-36 truncate text-muted-foreground hover:text-foreground hover:underline"
                    >
                      {item.title}
                    </button>
                  ) : (
                    <span className="max-w-48 truncate font-medium">{item.title}</span>
                  )}
                </span>
              ))}
            </nav>
            <span className="hidden min-w-0 flex-1 truncate text-right text-[11px] text-muted-foreground lg:block">
              {view.description}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 border-b border-border bg-background/80 px-4 py-2">
            <label className="flex min-w-48 flex-1 items-center gap-2 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs sm:max-w-72">
              <Search className="size-3.5 text-muted-foreground" />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Find a node in this level…"
                className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground"
              />
            </label>
            {(["all", ...TIER_ORDER] as const).map((filter) => (
              <button
                type="button"
                key={filter}
                onClick={() => setTierFilter(filter)}
                className={`rounded-full border px-2.5 py-1 text-[11px] capitalize transition-colors ${
                  tierFilter === filter
                    ? "border-primary bg-primary/10 font-medium text-foreground"
                    : "border-border bg-background text-muted-foreground hover:text-foreground"
                }`}
              >
                {filter !== "all" ? (
                  <span className={`mr-1.5 inline-block size-1.5 rounded-full ${TIER[filter].dotBg}`} />
                ) : null}
                {filter}
              </button>
            ))}
            <span className="ml-auto flex items-center gap-1.5 text-[10px] text-muted-foreground">
              <Layers3 className="size-3.5" />
              {view.level} · {visibleNodes.length} nodes
            </span>
          </div>

          {error ? (
            <div className="mx-4 mt-3 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          ) : null}

          <div className="relative min-h-0 flex-1 overflow-hidden bg-[radial-gradient(circle_at_center,var(--color-border)_1px,transparent_1px)] bg-[size:22px_22px]">
            <div
              className={`h-full origin-center transition-all duration-300 ease-out motion-reduce:transition-none ${
                phase === "out"
                  ? "scale-110 opacity-0"
                  : phase === "in"
                    ? "scale-90 opacity-0"
                    : "scale-100 opacity-100"
              }`}
            >
              <MapCanvas
                nodes={visibleNodes}
                edges={visibleEdges}
                selectedId={selectedFile?.id ?? null}
                onOpen={(node) => void openNode(node)}
              />
            </div>

            {busy ? (
              <div className="absolute inset-0 flex items-center justify-center bg-background/35 backdrop-blur-[1px]" role="status" aria-live="polite">
                <div className="flex items-center gap-3 rounded-full border border-border bg-background px-4 py-2 text-xs shadow-lg">
                  <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" />
                  <span>
                    Opening <strong>{pendingTitle}</strong> · calculating the next bounded level…
                  </span>
                </div>
              </div>
            ) : null}

            <div className="pointer-events-none absolute bottom-3 left-3 rounded-lg border border-border bg-background/90 p-2.5 text-[10px] text-muted-foreground shadow-sm backdrop-blur">
              <div className="flex flex-wrap gap-3">
                {TIER_ORDER.map((tier) => (
                  <span key={tier} className="flex items-center gap-1.5">
                    <span className={`size-2 rounded-full ${TIER[tier].dotBg}`} />
                    {TIER[tier].label}
                  </span>
                ))}
              </div>
              <p className="mt-1.5">File size = import degree · aggregate bars = tier mix</p>
            </div>
          </div>
        </section>

        {selectedFile ? <FileInspector node={selectedFile} onClose={() => setSelectedFile(null)} /> : null}
      </div>
    </div>
  );
}
