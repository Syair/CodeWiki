"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import { plural } from "@/components/wiki/feature-map/plural";
import { hiddenFoldedRequests, type CallTotals } from "@/lib/wiki/workspace/call-folds";
import { turnOn, useRelationVisibility, type HiddenRelations } from "@/components/wiki/workspace-map-visibility";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/**
 * Which way the Workspace Feature map is drawn (COD-296): folded, the API
 * call requests an approved, Fresh `calls` Connection cites drawn as that
 * Connection; raw, the original API-call arrows, one for each pair of
 * Features. Everything that says how a request is drawn reads it from
 * here, so no label describes a map the reader is not looking at.
 */
const RawView = createContext<{ raw: boolean; setRaw: (raw: boolean) => void }>({ raw: false, setRaw: () => {} });

/**
 * The map and what is read under it, drawn one way or the other. Both ways
 * are laid out on the server, so the switch asks nothing; it is kept while
 * the reader selects Features, since each selection renders the same tree
 * around it. Mounted whether or not anything folds, so the first fold after
 * a write does not remount what it wraps: an editor or a review open below
 * the map keeps its state.
 */
export function CallFoldView({ foldable, children }: { foldable: boolean; children: ReactNode }) {
  const [raw, setRaw] = useState(false);
  return (
    <RawView.Provider value={{ raw: foldable && raw, setRaw }}>
      <div {...(foldable && { "data-call-folds": raw ? "raw" : "folded" })}>{children}</div>
    </RawView.Provider>
  );
}

/** The switch, and what the map it draws shows. */
export function CallFoldSwitch({ totals }: { totals: CallTotals }) {
  const { raw, setRaw } = useContext(RawView);
  const { hidden } = useRelationVisibility();
  return (
    <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1.5">
      <p id="workspace-map-folds" className="text-sm text-muted-foreground" data-call-folds-summary>
        {foldCaption(raw, totals, hidden)}
      </p>
      <button
        type="button"
        aria-pressed={raw}
        aria-describedby="workspace-map-folds"
        onClick={() => setRaw(!raw)}
        // No colour transition: pressing swaps foreground and background, and a
        // frame between the two falls below contrast (COD-314).
        className={`rounded-md border px-2 py-0.5 text-xs font-medium ${FOCUS} ${
          raw ? "border-foreground/60 bg-foreground text-background" : "border-border bg-card hover:border-foreground/50"
        }`}
      >
        Show raw API-call arrows
      </button>
    </div>
  );
}

/** Whether the map is drawn with the raw API-call arrows now: what a note about the folds must say. */
export function useCallFoldRaw(): boolean {
  return useContext(RawView).raw;
}

/**
 * What the switch's caption says of the map: which way each folded request is
 * drawn, and, when the relationship kind that draws it is left off the
 * canvas, that it is not drawn now and which switch brings it back.
 */
export function foldCaption(raw: boolean, totals: CallTotals, hidden: HiddenRelations): string {
  const { foldedRequests: requests, foldedConnections: connections } = totals;
  if (raw) {
    if (hidden.has("call")) {
      return `The original API-call arrows are chosen, one for each pair of Features, but API calls are not drawn now: ${turnOn("call")} to see them.`;
    }
    return hidden.has("connection")
      ? "The original API-call arrows are drawn, one for each pair of Features; Connections are not drawn now."
      : "The original API-call arrows are drawn, one for each pair of Features, beside the Connections.";
  }
  const one = requests === 1;
  const drawnAs = `${plural(requests, "API call request")} ${one ? "is" : "are"} drawn as ${connections === 1 ? "the approved Connection that cites" : `the ${connections} approved Connections that cite`} ${one ? "it" : "them"}`;
  if (!hidden.has("connection")) return `${drawnAs}.`;
  const visible = requests - hiddenFoldedRequests(totals, hidden);
  if (visible > 0) {
    return `${plural(requests, "request")} covered by hidden Connections. ${plural(visible, "request")} ${visible === 1 ? "remains" : "remain"} visible on other Feature pairs. Turn on “Connections” to see the recorded links.`;
  }
  const instead = hidden.has("call") ? `${turnOn("call")} and show the raw arrows` : "show the raw arrows";
  return `${drawnAs}, and ${connections === 1 ? "it is" : "they are"} not drawn now: ${turnOn("connection")}, or ${instead}, to see ${one ? "it" : "them"}.`;
}

/** The map drawn the way the reader picked. */
export function CallFoldCanvas({ folded, raw }: { folded: ReactNode; raw: ReactNode }) {
  return useContext(RawView).raw ? raw : folded;
}

/**
 * What a call in the list says of its requests a Connection cites, on the map
 * the reader sees: how each request is drawn and, where that kind is left off
 * the canvas now, which switch draws it again.
 */
export function foldNote(raw: boolean, folded: number, of: number, hidden: HiddenRelations = new Set()): string {
  const callHidden = hidden.has("call") ? ` API calls are not drawn now: ${turnOn("call")} to see this arrow.` : "";
  const connectionHidden = hidden.has("connection") ? ` The Connection is not drawn now: ${turnOn("connection")} to see it.` : "";
  if (raw) {
    return folded === of
      ? `${of === 1 ? "It is" : `All ${of} are`} cited by an approved Connection, and drawn on this map as this arrow.${callHidden}`
      : `${folded} of its ${of} requests ${folded === 1 ? "is" : "are"} cited by an approved Connection; all are drawn on this map as this arrow.${callHidden}`;
  }
  return folded === of
    ? `Drawn on the map as the Connection that cites ${of === 1 ? "it" : `all ${of}`}.${connectionHidden}`
    : `${folded} of its ${of} requests drawn on the map as the Connection that cites them; the rest as this arrow.${connectionHidden}${callHidden}`;
}

/** A call in the list whose requests a Connection cites: its sentence and note follow the map drawn. */
export function FoldedCallItem({
  sentence,
  folded,
  of,
  children,
}: {
  sentence: string;
  folded: number;
  of: number;
  children: ReactNode;
}) {
  const note = foldNote(useContext(RawView).raw, folded, of, useRelationVisibility().hidden);
  return (
    <li aria-label={`${sentence} ${note}`} data-call-folded={folded}>
      {children}
      <p className="mt-0.5 pl-4 text-xs text-muted-foreground">{note}</p>
    </li>
  );
}

/** The count a Connection's folded requests open behind, said of the map drawn. */
export function FoldedCallsSummary({ count }: { count: number }) {
  const { hidden } = useRelationVisibility();
  if (useContext(RawView).raw) {
    const arrows = `${count === 1 ? "its call's arrow" : "their calls' arrows"}`;
    return `Cites ${plural(count, "API call request")}, drawn on this map as ${arrows}${hidden.has("call") ? `, not drawn now (${turnOn("call")})` : ""}`;
  }
  return `Drawn for ${plural(count, "API call request")} it cites${hidden.has("connection") ? `, not drawn now (${turnOn("connection")})` : ""}`;
}
