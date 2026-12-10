"use client";

import { useState, type ReactNode } from "react";
import { plural } from "@/components/wiki/feature-map/plural";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/**
 * The Workspace Feature map drawn one of two ways (COD-296): by default the
 * API call requests an approved, Fresh `calls` Connection cites are drawn
 * as that Connection; pressed, every request is its own dotted arrow again.
 * Both are laid out on the server, so the switch asks nothing; it is kept
 * while the reader selects Features, since each selection renders the same
 * tree around it.
 */
export function CallFoldSwitch({
  requests,
  connections,
  folded,
  raw,
}: {
  /** How many requests the folded map draws as a Connection. */
  requests: number;
  /** How many Connections they are drawn as. */
  connections: number;
  folded: ReactNode;
  raw: ReactNode;
}) {
  const [showRaw, setShowRaw] = useState(false);
  return (
    <div data-call-folds={showRaw ? "raw" : "folded"}>
      <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <p id="workspace-map-folds" className="text-sm text-muted-foreground" data-call-folds-summary>
          {showRaw
            ? "Every API call request is drawn as its own dotted arrow, beside the Connections."
            : `${plural(requests, "API call request")} ${requests === 1 ? "is" : "are"} drawn as ${connections === 1 ? "the approved Connection that cites" : `the ${connections} approved Connections that cite`} ${requests === 1 ? "it" : "them"}.`}
        </p>
        <button
          type="button"
          aria-pressed={showRaw}
          aria-describedby="workspace-map-folds"
          onClick={() => setShowRaw((shown) => !shown)}
          className={`rounded-md border px-2 py-0.5 text-xs font-medium transition-colors ${FOCUS} ${
            showRaw ? "border-foreground/60 bg-foreground text-background" : "border-border bg-card hover:border-foreground/50"
          }`}
        >
          Show raw API-call arrows
        </button>
      </div>
      {showRaw ? raw : folded}
    </div>
  );
}
