"use client";

/**
 * The graph's legend, which is also its type filter: colour is the page-type
 * channel (ADR-0016), so the key that explains the colours is the same control
 * that hides them. Below it, the two counts that say what you are looking at —
 * how many pages are unreachable in-graph, and the graph's overall size.
 */

import type { PageType } from "@/lib/wiki/page/schema";
import { PAGE_TYPE_LABEL } from "../vocab";
import { ORPHAN_RING, TYPE_COLOR, TYPE_ORDER } from "./graph-theme";

export function GraphLegend({
  visibleTypes,
  onToggleType,
  unlinkedCount,
  nodeCount,
  edgeCount,
}: {
  visibleTypes: Set<PageType>;
  onToggleType: (type: PageType) => void;
  unlinkedCount: number;
  nodeCount: number;
  edgeCount: number;
}) {
  return (
    <div className="pointer-events-auto absolute left-4 top-4 w-56 rounded-lg border border-border bg-background/90 p-3 text-xs shadow-sm backdrop-blur">
      <p className="mb-2 font-semibold uppercase tracking-wider text-[10px] text-muted-foreground">
        Page types
      </p>
      <ul className="space-y-1">
        {TYPE_ORDER.map((t) => (
          <li key={t}>
            <button
              onClick={() => onToggleType(t)}
              className={`flex w-full items-center gap-2 rounded px-1 py-0.5 text-left transition-colors hover:bg-muted ${
                visibleTypes.has(t) ? "" : "opacity-40"
              }`}
            >
              <span
                className="size-2.5 shrink-0 rounded-full"
                style={{ background: TYPE_COLOR[t] }}
              />
              <span className="flex-1">{PAGE_TYPE_LABEL[t]}</span>
            </button>
          </li>
        ))}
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
        {nodeCount} pages · {edgeCount} links
      </p>
    </div>
  );
}
