"use client";

/**
 * The graph's control column: typeahead over pages *and* cited files, then the
 * three optional layers (drift rings, shared-citation edges, community hulls).
 *
 * The layers are toggles rather than always-on because each one is a different
 * claim about the same nodes — freshness, unwritten relatedness, clustering —
 * and drawn together they are unreadable. The drift sweep is only run when its
 * layer is first asked for.
 */

import { useId } from "react";
import { Activity, Boxes, FileCode, Loader2, Search, Spline } from "lucide-react";
import type { PageType } from "@/lib/wiki/page/schema";
import type { CitedFile } from "@/lib/wiki/links/page-graph";
import { OVERLAP_EDGE_COLOR, TYPE_COLOR } from "./graph-theme";

export type GraphNodeMatch = { id: string; title: string; type: PageType };

export function GraphControls({
  query,
  onQueryChange,
  matches,
  fileMatches,
  onPickNode,
  onPickFile,
  driftOn,
  driftLoading,
  onToggleDrift,
  overlapCount,
  showOverlap,
  onToggleOverlap,
  showHulls,
  onToggleHulls,
}: {
  query: string;
  onQueryChange: (value: string) => void;
  matches: GraphNodeMatch[];
  fileMatches: CitedFile[];
  onPickNode: (id: string) => void;
  onPickFile: (file: CitedFile) => void;
  driftOn: boolean;
  driftLoading: boolean;
  onToggleDrift: () => void;
  overlapCount: number;
  showOverlap: boolean;
  onToggleOverlap: () => void;
  showHulls: boolean;
  onToggleHulls: () => void;
}) {
  const searchId = useId();

  return (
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
            onChange={(e) => onQueryChange(e.target.value)}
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
                  onClick={() => onPickNode(n.id)}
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
                  onClick={() => onPickFile(f)}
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

      <LayerToggle
        on={driftOn}
        onClick={onToggleDrift}
        title="Ring each page by drift state (stale/broken). Runs the freshness sweep on first use."
        icon={
          driftLoading ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <Activity className="size-3.5" />
          )
        }
      >
        {driftOn ? "Drift overlay on" : "Show drift"}
      </LayerToggle>

      {/* Shared-citation overlap edges (COD-12) */}
      <LayerToggle
        on={showOverlap}
        onClick={onToggleOverlap}
        disabled={overlapCount === 0}
        title="Show shared-citation links: page pairs that cite the same code but aren't cross-linked."
        icon={
          <Spline
            className="size-3.5"
            style={showOverlap ? { color: OVERLAP_EDGE_COLOR } : undefined}
          />
        }
      >
        {showOverlap ? "Shared-citation on" : "Shared-citation links"}
        <span className="text-[10px]">{overlapCount}</span>
      </LayerToggle>

      {/* Louvain community hulls (COD-13) */}
      <LayerToggle
        on={showHulls}
        onClick={onToggleHulls}
        title="Shade clusters: communities detected over links + shared citations, drawn as background regions."
        icon={<Boxes className="size-3.5" />}
      >
        {showHulls ? "Clusters on" : "Show clusters"}
      </LayerToggle>
    </div>
  );
}

function LayerToggle({
  on,
  onClick,
  disabled = false,
  title,
  icon,
  children,
}: {
  on: boolean;
  onClick: () => void;
  disabled?: boolean;
  title: string;
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={`flex items-center justify-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs shadow-sm backdrop-blur transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
        on
          ? "border-primary bg-primary/10 font-medium text-foreground"
          : "border-border bg-background/90 text-muted-foreground hover:text-foreground"
      }`}
    >
      {icon}
      {children}
    </button>
  );
}
