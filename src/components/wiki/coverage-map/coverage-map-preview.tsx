"use client";

import Link from "next/link";
import {
  ArrowLeft,
  ChevronRight,
  ExternalLink,
  FileCode2,
  Gauge,
  Layers3,
  LoaderCircle,
  Map as MapIcon,
  RefreshCw,
  Rows3,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import {
  startTransition,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  CoverageMapEdge,
  CoverageMapNode,
  CoverageMapTier,
  CoverageMapView,
} from "@/lib/wiki/coverage-map";

type TierFilter = CoverageMapTier | "all";
type TransitionPhase = "idle" | "out" | "in";

const TIER = {
  documented: {
    label: "Documented",
    dot: "#22c55e",
    soft: "#dcfce7",
    text: "text-emerald-700 dark:text-emerald-300",
    chip: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-100",
  },
  mapped: {
    label: "Mapped",
    dot: "#eab308",
    soft: "#fef9c3",
    text: "text-amber-700 dark:text-amber-300",
    chip: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-100",
  },
  unmapped: {
    label: "Unmapped",
    dot: "#ef4444",
    soft: "#fee2e2",
    text: "text-rose-700 dark:text-rose-300",
    chip: "bg-rose-100 text-rose-900 dark:bg-rose-950 dark:text-rose-100",
  },
} as const;

function tierOf(node: CoverageMapNode): CoverageMapTier {
  if (node.counts.unmapped >= node.counts.documented && node.counts.unmapped >= node.counts.mapped) {
    return "unmapped";
  }
  return node.counts.documented >= node.counts.mapped ? "documented" : "mapped";
}

function pct(part: number, total: number): string {
  return total === 0 ? "0%" : `${Math.round((part / total) * 100)}%`;
}

function shorten(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

type PositionedNode = CoverageMapNode & { x: number; y: number };

function positionNodes(nodes: readonly CoverageMapNode[]): PositionedNode[] {
  if (nodes.length === 0) return [];
  if (nodes.length === 1) return [{ ...nodes[0], x: 500, y: 285 }];
  const columns = Math.min(6, Math.max(2, Math.ceil(Math.sqrt(nodes.length * 1.45))));
  const rows = Math.ceil(nodes.length / columns);
  const width = 820;
  const height = 440;
  const xStep = columns === 1 ? 0 : width / (columns - 1);
  const yStep = rows === 1 ? 0 : height / (rows - 1);
  return nodes.map((node, index) => {
    const row = Math.floor(index / columns);
    const column = index % columns;
    const rowCount = Math.min(columns, nodes.length - row * columns);
    const rowOffset = ((columns - rowCount) * xStep) / 2;
    return {
      ...node,
      x: 90 + rowOffset + column * xStep,
      y: rows === 1 ? 285 : 70 + row * yStep + (column % 2 === 0 ? 0 : 14),
    };
  });
}

function MapCanvas({
  nodes,
  edges,
  selectedId,
  onOpen,
}: {
  nodes: CoverageMapNode[];
  edges: CoverageMapEdge[];
  selectedId: string | null;
  onOpen: (node: CoverageMapNode) => void;
}) {
  const positioned = useMemo(() => positionNodes(nodes), [nodes]);
  const byId = useMemo(
    () => new Map(positioned.map((node) => [node.id, node])),
    [positioned],
  );
  // Each node is a focusable `<g>` that turns the browser's own focus ring off.
  // Tracking focus lets us draw a replacement *inside* the SVG: CSS `outline`
  // support on SVG containers varies by engine, and a keyboard user tabbing
  // through a 40-node map with no visible position has no way to use it at all.
  const [focusedId, setFocusedId] = useState<string | null>(null);

  if (nodes.length === 0) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        No nodes match these filters.
      </div>
    );
  }

  return (
    <svg
      viewBox="0 0 1000 570"
      className="h-full min-h-[28rem] w-full"
      role="group"
      aria-label="Interactive Coverage Map"
    >
      <g aria-hidden="true">
        {edges.map((edge, index) => {
          const source = byId.get(edge.source);
          const target = byId.get(edge.target);
          if (!source || !target) return null;
          const bend = (index % 2 === 0 ? 1 : -1) * Math.min(38, Math.abs(target.x - source.x) / 8);
          const midX = (source.x + target.x) / 2;
          const midY = (source.y + target.y) / 2 + bend;
          return (
            <path
              key={`${edge.source}:${edge.target}`}
              d={`M ${source.x} ${source.y} Q ${midX} ${midY} ${target.x} ${target.y}`}
              fill="none"
              stroke="currentColor"
              className="text-border"
              strokeOpacity={0.9}
              strokeWidth={Math.min(5, 0.8 + Math.log2(edge.weight + 1))}
              strokeLinecap="round"
            />
          );
        })}
      </g>

      {positioned.map((node) => {
        const tier = tierOf(node);
        const colors = TIER[tier];
        const isFile = node.kind === "file";
        const selected = selectedId === node.id;
        const barWidth = 116;
        const documentedWidth = (node.counts.documented / node.fileCount) * barWidth;
        const mappedWidth = (node.counts.mapped / node.fileCount) * barWidth;
        const radius = 10 + Math.min(11, Math.sqrt(node.degree) * 1.6);
        const focused = focusedId === node.id;
        return (
          <g
            key={node.id}
            transform={`translate(${node.x} ${node.y})`}
            role="button"
            tabIndex={0}
            aria-label={`${node.title}. ${node.subtitle}. ${node.navigable ? "Open next level" : "Show file details"}`}
            className="cursor-pointer outline-none"
            onClick={() => onOpen(node)}
            onFocus={() => setFocusedId(node.id)}
            onBlur={() => setFocusedId(null)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onOpen(node);
              }
            }}
          >
            <title>{`${node.title} — ${node.subtitle}`}</title>
            {isFile ? (
              <>
                {focused ? (
                  <circle
                    r={radius + 11}
                    fill="none"
                    stroke="currentColor"
                    className="text-ring"
                    strokeWidth="2.5"
                    strokeDasharray="4 3"
                  />
                ) : null}
                {selected ? (
                  <circle r={radius + 7} fill="none" stroke={colors.dot} strokeWidth="3" opacity="0.45" />
                ) : null}
                <circle
                  r={radius}
                  fill={colors.dot}
                  stroke="white"
                  strokeWidth="3"
                  className="transition-[r,opacity] duration-200 hover:opacity-80"
                />
                <text
                  y={radius + 18}
                  textAnchor="middle"
                  className="fill-foreground text-[11px] font-medium"
                >
                  {shorten(node.title, 18)}
                </text>
                <text
                  y={radius + 33}
                  textAnchor="middle"
                  className="fill-muted-foreground text-[9px]"
                >
                  degree {node.degree}
                </text>
              </>
            ) : (
              <>
                {focused ? (
                  <rect
                    x="-84"
                    y="-45"
                    width="168"
                    height="90"
                    rx="22"
                    fill="none"
                    stroke="currentColor"
                    className="text-ring"
                    strokeWidth="2.5"
                    strokeDasharray="4 3"
                  />
                ) : null}
                <rect
                  x="-78"
                  y="-39"
                  width="156"
                  height="78"
                  rx="18"
                  fill={colors.soft}
                  stroke={selected ? colors.dot : "currentColor"}
                  strokeWidth={selected ? 3 : 1.5}
                  className="text-border transition-opacity duration-200 hover:opacity-80 dark:opacity-90"
                />
                <text x="-61" y="-14" className="fill-slate-900 text-[12px] font-semibold">
                  {shorten(node.title, 18)}
                </text>
                <text x="-61" y="4" className="fill-slate-500 text-[9px]">
                  {shorten(node.subtitle, 29)}
                </text>
                <rect x="-58" y="18" width={barWidth} height="6" rx="3" fill="#fee2e2" />
                <rect x="-58" y="18" width={documentedWidth} height="6" rx="3" fill={TIER.documented.dot} />
                <rect
                  x={-58 + documentedWidth}
                  y="18"
                  width={mappedWidth}
                  height="6"
                  fill={TIER.mapped.dot}
                />
                <text x="0" y="52" textAnchor="middle" className="fill-muted-foreground text-[9px]">
                  open to inspect
                </text>
              </>
            )}
          </g>
        );
      })}
    </svg>
  );
}

function FileInspector({ node, onClose }: { node: CoverageMapNode; onClose: () => void }) {
  const tier = tierOf(node);
  const info = TIER[tier];
  return (
    <aside className="w-80 shrink-0 overflow-y-auto border-l border-border bg-background p-5">
      <div className="flex items-start gap-3">
        <FileCode2 className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <p className="break-all font-mono text-sm font-semibold">{node.path}</p>
          <span className={`mt-2 inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold ${info.chip}`}>
            {info.label}
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
          aria-label="Close file details"
        >
          <X className="size-4" />
        </button>
      </div>

      <dl className="mt-6 space-y-4 text-xs">
        <div className="flex justify-between gap-4">
          <dt className="text-muted-foreground">Import degree</dt>
          <dd className="font-mono font-medium tabular-nums">{node.degree}</dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt className="text-muted-foreground">Area</dt>
          <dd className="max-w-40 text-right font-medium">{node.areaTitle ?? "No Area"}</dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt className="text-muted-foreground">Documented by</dt>
          <dd className="font-medium tabular-nums">{node.documentedBy.length} page{node.documentedBy.length === 1 ? "" : "s"}</dd>
        </div>
      </dl>

      {node.documentedBy.length > 0 ? (
        <section className="mt-6 border-t border-border pt-4">
          <h3 className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            Covering pages
          </h3>
          <ul className="mt-2 space-y-1.5">
            {node.documentedBy.slice(0, 5).map((page) => (
              <li key={page.url}>
                <Link href={page.url} className="flex items-center gap-1.5 text-xs hover:underline">
                  <span className="min-w-0 flex-1 truncate">{page.title}</span>
                  <ExternalLink className="size-3 shrink-0 text-muted-foreground" />
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <div className="mt-7 space-y-2">
        {node.planUrl ? (
          <Link
            href={node.planUrl}
            className="flex w-full items-center justify-center gap-2 rounded-md bg-primary px-3 py-2 text-xs font-medium text-primary-foreground hover:bg-primary/90"
          >
            <Sparkles className="size-3.5" />
            {node.areaTitle ? "Plan this Area" : "Plan this coverage gap"}
          </Link>
        ) : null}
        {node.areaUrl ? (
          <Link
            href={node.areaUrl}
            className="flex w-full items-center justify-center gap-2 rounded-md border border-border px-3 py-2 text-xs font-medium hover:bg-muted"
          >
            <ExternalLink className="size-3.5" />
            Open Area overview
          </Link>
        ) : (
          <Link
            href="/wiki/consolidate"
            className="flex w-full items-center justify-center gap-2 rounded-md border border-border px-3 py-2 text-xs font-medium hover:bg-muted"
          >
            <RefreshCw className="size-3.5" />
            Refresh Areas
          </Link>
        )}
      </div>
    </aside>
  );
}

function Stat({
  tier,
  count,
  total,
}: {
  tier: CoverageMapTier;
  count: number;
  total: number;
}) {
  const info = TIER[tier];
  return (
    <div className="flex min-w-32 items-center gap-3 rounded-lg border border-border bg-background px-3 py-2">
      <span className="size-2.5 rounded-full" style={{ backgroundColor: info.dot }} />
      <div>
        <p className="text-[10px] text-muted-foreground">{info.label}</p>
        <p className="text-sm font-semibold tabular-nums">
          {count} <span className={`ml-1 text-[10px] font-medium ${info.text}`}>{pct(count, total)}</span>
        </p>
      </div>
    </div>
  );
}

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

  const settleNewView = (next: CoverageMapView, previous: CoverageMapView) => {
    startTransition(() => {
      setHistory((items) => [...items, previous]);
      setView(next);
      setSelectedFile(null);
      setQuery("");
      setTierFilter("all");
      setPhase("in");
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
    try {
      // The node id is the whole request: its Parent is the server's to derive.
      const params = new URLSearchParams({ node: node.id });
      if (view.snapshotToken) params.set("snapshot", view.snapshotToken);
      const responsePromise = fetch(`/api/coverage-map?${params}`, {
        cache: "no-store",
        signal: controller.signal,
      });
      const [response] = await Promise.all([responsePromise, wait(280)]);
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? "Couldn't open this map level.");
      }
      const next = (await response.json()) as CoverageMapView;
      settleNewView(next, view);
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(cause instanceof Error ? cause.message : "Couldn't open this map level.");
        setPhase("idle");
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  const restoreHistory = async (index: number) => {
    if (busy || index < 0 || index >= history.length) return;
    setBusy(true);
    setPendingTitle(history[index].title);
    setPhase("out");
    await wait(190);
    const next = history[index];
    startTransition(() => {
      setView(next);
      setHistory((items) => items.slice(0, index));
      setSelectedFile(null);
      setQuery("");
      setTierFilter("all");
      setPhase("in");
    });
    window.requestAnimationFrame(() =>
      window.requestAnimationFrame(() => setPhase("idle")),
    );
    setBusy(false);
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
              <span className="rounded-full border border-border px-1.5 py-0.5 font-sans text-[9px] uppercase tracking-wider">
                MVP preview
              </span>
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
          <Stat tier="documented" count={rootTotals.documented} total={rootTotals.files} />
          <Stat tier="mapped" count={rootTotals.mapped} total={rootTotals.files} />
          <Stat tier="unmapped" count={rootTotals.unmapped} total={rootTotals.files} />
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
            {(["all", "documented", "mapped", "unmapped"] as const).map((filter) => (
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
                  <span className="mr-1.5 inline-block size-1.5 rounded-full" style={{ backgroundColor: TIER[filter].dot }} />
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
                {(["documented", "mapped", "unmapped"] as const).map((tier) => (
                  <span key={tier} className="flex items-center gap-1.5">
                    <span className="size-2 rounded-full" style={{ backgroundColor: TIER[tier].dot }} />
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
