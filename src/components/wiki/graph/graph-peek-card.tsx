"use client";

/**
 * The peek card for the focused node: what the node is, how connected it is,
 * a few neighbours to hop to, and the way out to the Page itself.
 *
 * It exists so selecting a node answers "what is this?" without leaving the
 * graph — the exploration is the point, and every hop that costs a page load
 * ends it.
 */

import Link from "next/link";
import { ExternalLink, X } from "lucide-react";
import type { PageType } from "@/lib/wiki/page/schema";
import type { RefStatus } from "@/lib/drift/check";
import { canonicalPageUrl } from "@/lib/wiki/page/page-url";
import { PAGE_TYPE_LABEL } from "../vocab";
import { TYPE_COLOR } from "./graph-theme";

type PeekNode = {
  id: string;
  slug: string;
  title: string;
  type: PageType;
  isOrphan: boolean;
};

export function GraphPeekCard({
  node,
  inbound,
  outbound,
  neighborIds,
  nodeById,
  driftState,
  onPick,
  onClose,
}: {
  node: PeekNode;
  inbound: number;
  outbound: number;
  neighborIds: string[];
  nodeById: Map<string, PeekNode>;
  /** The node's drift state, or null when the overlay is off / unloaded. */
  driftState: RefStatus | "unknown" | null;
  onPick: (id: string) => void;
  onClose: () => void;
}) {
  return (
    <div className="absolute bottom-4 left-4 w-72 rounded-lg border border-border bg-background/95 p-3 shadow-md backdrop-blur">
      <div className="flex items-start gap-2">
        <span
          className="mt-1 size-2.5 shrink-0 rounded-full"
          style={{ background: TYPE_COLOR[node.type] }}
        />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{node.title}</p>
          <p className="text-[11px] text-muted-foreground">
            {PAGE_TYPE_LABEL[node.type]}
            {node.isOrphan && " · unlinked"}
            {driftState && ` · ${driftState}`}
          </p>
        </div>
        <button
          onClick={onClose}
          className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
          aria-label="Close"
        >
          <X className="size-3.5" />
        </button>
      </div>

      <p className="mt-2 text-[11px] text-muted-foreground">
        {inbound} inbound · {outbound} outbound
      </p>

      <NeighborChips ids={neighborIds} nodeById={nodeById} onPick={onPick} />

      {/* A link, not a button that pushes: this is the one control in the
          graph whose whole purpose is going somewhere, and the natural thing
          to do from an exploration view is open the page in a new tab while
          keeping the graph. A button gives up middle-click, Cmd-click, and
          "Copy link address" for nothing. */}
      <Link
        href={canonicalPageUrl(node)}
        className="mt-2.5 flex w-full items-center justify-center gap-1.5 rounded-md bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90"
      >
        <ExternalLink className="size-3.5" aria-hidden="true" />
        Open page
      </Link>
      <p className="mt-1.5 text-center text-[10px] text-muted-foreground">
        Double-click a node to open it
      </p>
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
