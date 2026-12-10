"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { plural } from "@/components/wiki/feature-map/plural";
import { useCallFoldRaw } from "@/components/wiki/workspace-call-folds";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/**
 * The thing the Workspace Feature map's panel reads (COD-303): a Feature of a
 * member, a Connection or an External, named as its URL names it. A caller
 * that adds an action about the selection (COD-305's "Ask about this") takes
 * it from here; nothing in this ticket does.
 */
export type MapSubject =
  | { kind: "feature"; projectId: string; featureId: string; name: string; memberName: string }
  | { kind: "connection"; connectionId: string; sentence: string }
  | { kind: "external"; key: string; name: string };

/** The relationships the map can draw, each shown or hidden on its own. */
export const RELATION_KINDS = ["hand-over", "connection", "call"] as const;
export type RelationKind = (typeof RELATION_KINDS)[number];

const RELATION_WORDS: Record<RelationKind, string> = {
  "hand-over": "Hand-overs",
  connection: "Connections",
  call: "API calls",
};

type Hidden = ReadonlySet<RelationKind>;
const Filters = createContext<{ hidden: Hidden; toggle: (kind: RelationKind) => void }>({
  hidden: new Set(),
  toggle: () => {},
});

/**
 * Which relationships the canvas draws (COD-303). Presentation only: held in
 * this tab's memory and nowhere else, it reads and writes nothing, and it
 * hides lines on the canvas without touching the lists under the map, so
 * every Hand-over, call, Connection and named gap stays readable there.
 */
export function MapFilterView({ children }: { children: ReactNode }) {
  const [hidden, setHidden] = useState<Hidden>(new Set());
  const toggle = (kind: RelationKind) =>
    setHidden((current) => {
      const next = new Set(current);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
  return <Filters.Provider value={{ hidden, toggle }}>{children}</Filters.Provider>;
}

/**
 * The canvas, with the lines of each hidden kind taken off it by style alone:
 * the laid-out map, its boxes and its paths stay exactly as the server drew them.
 */
export function FilteredCanvas({ children }: { children: ReactNode }) {
  const { hidden } = useContext(Filters);
  return (
    <div
      data-map-filters={RELATION_KINDS.filter((kind) => !hidden.has(kind)).join(" ")}
      {...(hidden.has("hand-over") && { "data-hide-hand-over": "" })}
      {...(hidden.has("connection") && { "data-hide-connection": "" })}
      {...(hidden.has("call") && { "data-hide-call": "" })}
      className="[&[data-hide-call]_g[data-arrow-kind=call]]:hidden [&[data-hide-connection]_[data-connection-label]]:hidden [&[data-hide-connection]_g[data-arrow-kind=connection]]:hidden [&[data-hide-hand-over]_g[data-arrow-kind=hand-over]]:hidden"
    >
      {children}
    </div>
  );
}

/**
 * One switch per relationship kind. With the folded view (COD-296) a request
 * an approved Connection cites is drawn as that Connection, so hiding the
 * Connections hides those requests too: the bar says so and points to the
 * raw arrows, rather than drawing a map the two switches disagree about.
 */
export function MapFilterBar({ foldedRequests }: { foldedRequests: number }) {
  const { hidden, toggle } = useContext(Filters);
  const raw = useCallFoldRaw();
  const shown = RELATION_KINDS.filter((kind) => !hidden.has(kind));
  return (
    <div className="mb-2" data-map-filter-bar>
      <div role="group" aria-labelledby="workspace-map-filters" className="flex flex-wrap items-center gap-1.5">
        <span id="workspace-map-filters" className="mr-1 text-xs text-muted-foreground">
          Draw on the map:
        </span>
        {RELATION_KINDS.map((kind) => (
          <button
            key={kind}
            type="button"
            aria-pressed={!hidden.has(kind)}
            onClick={() => toggle(kind)}
            data-map-filter={kind}
            className={`rounded-md border px-2 py-0.5 text-xs font-medium transition-colors ${FOCUS} ${
              hidden.has(kind)
                ? "border-dashed border-border text-muted-foreground line-through hover:border-foreground/50"
                : "border-foreground/60 bg-card text-foreground hover:border-foreground"
            }`}
          >
            {RELATION_WORDS[kind]}
          </button>
        ))}
      </div>
      {/* Said, not only shown: a screen reader hears what the canvas now leaves out. */}
      <p aria-live="polite" className="mt-1 text-xs text-muted-foreground" data-map-filter-status>
        {shown.length === RELATION_KINDS.length
          ? "Every relationship is drawn."
          : `Not drawn: ${RELATION_KINDS.filter((kind) => hidden.has(kind))
              .map((kind) => RELATION_WORDS[kind])
              .join(", ")}. The lists under the map still name every one.`}
        {hidden.has("connection") && !raw && foldedRequests > 0 && (
          <>
            {" "}
            {plural(foldedRequests, "API call request")} drawn as {foldedRequests === 1 ? "a Connection is" : "Connections are"} hidden
            with them; show the raw API-call arrows to draw {foldedRequests === 1 ? "it" : "them"} as calls.
          </>
        )}
      </p>
    </div>
  );
}

/**
 * The selected Feature, Connection or External, read in a panel beside the
 * map on a wide screen and under it on a narrow one. It is a complementary
 * landmark named by its heading, and a new selection moves focus to that
 * heading, so a keyboard or screen-reader reader who picked a box from the
 * map lands on what it says. The first render keeps focus where it is: a
 * reload or a shared link is not a selection the reader just made.
 */
export function MapDetailPanel({
  subjectKey,
  labelledBy,
  children,
}: {
  /** Changes with the selection; focus follows it. */
  subjectKey: string;
  /** The id of the heading the panel's content gives it. */
  labelledBy: string;
  children: ReactNode;
}) {
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    document.getElementById(labelledBy)?.focus();
  }, [subjectKey, labelledBy]);
  return (
    <aside
      aria-labelledby={labelledBy}
      data-map-detail-panel
      className="mt-4 min-w-0 lg:sticky lg:top-4 lg:mt-0 lg:max-h-[calc(100dvh-8rem)] lg:overflow-y-auto"
    >
      {children}
    </aside>
  );
}
