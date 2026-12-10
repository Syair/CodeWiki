"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import { plural } from "@/components/wiki/feature-map/plural";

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
export function CallFoldSwitch({
  requests,
  connections,
}: {
  /** How many requests the folded map draws as a Connection. */
  requests: number;
  /** How many Connections they are drawn as. */
  connections: number;
}) {
  const { raw, setRaw } = useContext(RawView);
  return (
    <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1.5">
      <p id="workspace-map-folds" className="text-sm text-muted-foreground" data-call-folds-summary>
        {raw
          ? "The original API-call arrows are drawn, one for each pair of Features, beside the Connections."
          : `${plural(requests, "API call request")} ${requests === 1 ? "is" : "are"} drawn as ${connections === 1 ? "the approved Connection that cites" : `the ${connections} approved Connections that cite`} ${requests === 1 ? "it" : "them"}.`}
      </p>
      <button
        type="button"
        aria-pressed={raw}
        aria-describedby="workspace-map-folds"
        onClick={() => setRaw(!raw)}
        className={`rounded-md border px-2 py-0.5 text-xs font-medium transition-colors ${FOCUS} ${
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

/** The map drawn the way the reader picked. */
export function CallFoldCanvas({ folded, raw }: { folded: ReactNode; raw: ReactNode }) {
  return useContext(RawView).raw ? raw : folded;
}

/** What a call in the list says of its requests a Connection cites, on the map the reader sees. */
export function foldNote(raw: boolean, folded: number, of: number): string {
  if (raw) {
    return folded === of
      ? `${of === 1 ? "It is" : `All ${of} are`} cited by an approved Connection, and drawn on this map as this arrow.`
      : `${folded} of its ${of} requests ${folded === 1 ? "is" : "are"} cited by an approved Connection; all are drawn on this map as this arrow.`;
  }
  return folded === of
    ? `Drawn on the map as the Connection that cites ${of === 1 ? "it" : `all ${of}`}.`
    : `${folded} of its ${of} requests drawn on the map as the Connection that cites them; the rest as this arrow.`;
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
  const note = foldNote(useContext(RawView).raw, folded, of);
  return (
    <li aria-label={`${sentence} ${note}`} data-call-folded={folded}>
      {children}
      <p className="mt-0.5 pl-4 text-xs text-muted-foreground">{note}</p>
    </li>
  );
}

/** The count a Connection's folded requests open behind, said of the map drawn. */
export function FoldedCallsSummary({ count }: { count: number }) {
  return useContext(RawView).raw
    ? `Cites ${plural(count, "API call request")}, drawn on this map as ${count === 1 ? "its call's arrow" : "their calls' arrows"}`
    : `Drawn for ${plural(count, "API call request")} it cites`;
}
