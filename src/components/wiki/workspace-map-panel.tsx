"use client";

import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { hiddenFoldedRequests, visibleRequests, type CallTotals } from "@/lib/wiki/workspace/call-folds";
import { plural } from "@/components/wiki/feature-map/plural";
import { useRouter } from "@/components/wiki/project-link";
import { useCallFoldRaw } from "@/components/wiki/workspace-call-folds";
import {
  RELATION_KINDS,
  RELATION_WORDS,
  RelationVisibility,
  turnOn,
  useRelationVisibility,
} from "@/components/wiki/workspace-map-visibility";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/**
 * The thing the Workspace Feature map's panel reads (COD-303): a Feature of a
 * member, a Connection or an External, named as its URL names it. A caller
 * that adds an action about the selection (COD-305's "Ask about this") takes
 * it from here. A Connection carries the Features at its ends by their ids,
 * an External end being no member's.
 */
export type MapSubject =
  | { kind: "feature"; projectId: string; featureId: string; name: string; memberName: string }
  | {
      kind: "connection";
      connectionId: string;
      sentence: string;
      features: readonly { projectId: string; featureId: string }[];
    }
  | { kind: "external"; key: string; name: string };

/**
 * Which relationships the canvas draws (COD-303). Presentation only: held in
 * this tab's memory and nowhere else, it reads and writes nothing, and it
 * hides lines on the canvas without touching the lists under the map, so
 * every Hand-over, call, Connection and named gap stays readable there.
 */
export const MapFilterView = RelationVisibility;

/**
 * The canvas, with the lines of each hidden kind taken off it by style alone:
 * the laid-out map, its boxes and its paths stay exactly as the server drew them.
 */
export function FilteredCanvas({ children }: { children: ReactNode }) {
  const { hidden } = useRelationVisibility();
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
export function MapFilterBar({ totals }: { totals: CallTotals }) {
  const { hidden, toggle } = useRelationVisibility();
  const raw = useCallFoldRaw();
  const visible = visibleRequests(totals, raw, hidden);
  const unmapped = totals.requests - totals.projectedRequests;
  const foldedRequests = hiddenFoldedRequests(totals, hidden);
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
            // No transition: on and off change text colour at once (COD-314).
            className={`rounded-md border px-2 py-0.5 text-xs font-medium ${FOCUS} ${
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
          ? (unmapped > 0 ? "All relationship types are enabled." : "Every relationship is drawn.")
          : `Not drawn: ${RELATION_KINDS.filter((kind) => hidden.has(kind))
              .map((kind) => RELATION_WORDS[kind])
              .join(", ")}. The lists under the map still name every one.`}
        {totals.requests > 0 && (
          <span data-visible-requests> {visible} of {totals.requests} observed HTTP {totals.requests === 1 ? "request" : "requests"} visible.</span>
        )}
        {unmapped > 0 && (
          <span> {plural(unmapped, "request")} {unmapped === 1 ? "has" : "have"} no Feature pair to draw. See the gaps below.</span>
        )}
        {hidden.has("connection") && !raw && foldedRequests > 0 && (
          <>
            {" "}
            {plural(foldedRequests, "API call request")} drawn as {foldedRequests === 1 ? "a Connection is" : "Connections are"} hidden
            with them: {turnOn("connection")}, or{" "}
            {hidden.has("call") ? `${turnOn("call")} and show the raw API-call arrows` : "show the raw API-call arrows"}, to see{" "}
            {foldedRequests === 1 ? "it" : "them"}.
          </>
        )}
      </p>
    </div>
  );
}

/**
 * Where keyboard focus goes as the selection changes (COD-303). Rendered
 * whether or not anything is selected, so it sees every transition, the
 * first opening included, with React running its effect once per change as
 * production does:
 *
 * - a selection opened or changed: the panel's heading, remembering what
 *   opened it (a box, a list link) unless the reader moved within the panel;
 * - the panel closed: back to that opener, or to the canvas's first control
 *   when the opener is gone or cannot take focus (hidden by a filter);
 * - the first render, a reload or a shared link included: nothing moves, as
 *   the reader made no selection on this page yet.
 */
export function MapSelectionFocus({
  subjectKey,
  headingId,
  up,
}: {
  subjectKey: string | null;
  headingId: string | null;
  /** The map with nothing selected, which Escape opens as the panel's Close does. */
  up: string;
}) {
  const router = useRouter();
  const shown = useRef(subjectKey);
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    // The first render, and a development re-run of its effect, see no change.
    if (shown.current === subjectKey) return;
    shown.current = subjectKey;
    if (subjectKey !== null && headingId !== null) {
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== document.body && !active.closest("[data-map-detail-panel]")) {
        opener.current = active;
      }
      document.getElementById(headingId)?.focus();
      return;
    }
    // Asked, then checked: an opener can be connected yet unable to take focus, such as a
    // Connection's label its filter has hidden with display: none.
    const back = opener.current;
    opener.current = null;
    back?.focus();
    if (!back || document.activeElement !== back) document.querySelector<HTMLElement>("[data-map-filter]")?.focus();
  }, [subjectKey, headingId]);

  // The panel takes a third of the map's width, so what was just picked can end
  // up past the canvas's edge. Pan the canvas alone, and pan it back on close.
  const panned = useRef<number | null>(null);
  useLayoutEffect(() => {
    const canvas = document.querySelector<HTMLElement>("[data-map-canvas-area] [data-flow-diagram]");
    if (!canvas) return;
    if (subjectKey === null) {
      if (panned.current !== null) canvas.scrollLeft = panned.current;
      panned.current = null;
      return;
    }
    panned.current ??= canvas.scrollLeft;
    const picked =
      canvas.querySelector<HTMLElement>("[data-emphasis=selected]") ??
      canvas.querySelector<HTMLElement>(`[data-connection-label="${CSS.escape(subjectKey)}"]`);
    if (!picked) return;
    const box = picked.getBoundingClientRect();
    const view = canvas.getBoundingClientRect();
    if (box.left >= view.left + 24 && box.right <= view.right - 24) return;
    canvas.scrollLeft += box.left + box.width / 2 - (view.left + view.width / 2);
  }, [subjectKey]);

  useEffect(() => {
    if (subjectKey === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select"))) return;
      // A dialog on top, a form's or Ask, takes its own Escape.
      if (document.querySelector("[role=dialog], [role=alertdialog]")) return;
      event.preventDefault();
      router.push(up, { scroll: false });
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [router, subjectKey, up]);
  return null;
}

/**
 * The selected Feature, Connection or External, read in a panel beside the
 * map on a wide screen and under it on a narrow one: a complementary
 * landmark named by its heading. {@link MapSelectionFocus} moves focus to it.
 */
export function MapDetailPanel({
  labelledBy,
  children,
}: {
  /** The id of the heading the panel's content gives it. */
  labelledBy: string;
  children: ReactNode;
}) {
  return (
    <aside
      aria-labelledby={labelledBy}
      data-map-detail-panel
      // Member and Feature names, routes and paths may each be one long unbroken token: they break anywhere.
      className="mt-4 min-w-0 [overflow-wrap:anywhere] lg:sticky lg:top-4 lg:mt-0 lg:max-h-[calc(100dvh-8rem)] lg:overflow-y-auto"
    >
      {children}
    </aside>
  );
}
