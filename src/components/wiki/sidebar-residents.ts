"use client";

import { useEffect, useState } from "react";
import type { RefStatus } from "@/lib/drift/check";
import type { PageSummary } from "@/lib/wiki/store/read";
import { readConsolidation } from "@/lib/wiki/consolidation/consolidate-client";
import { readDriftRollup } from "@/lib/wiki/freshness/drift-client";
import { isTerminal, type OutlinePhase } from "@/lib/wiki/planning/outline-phase";
import {
  refreshOutlineState,
  rescheduleOutlineState,
  subscribeOutlineState,
} from "@/lib/wiki/planning/planning-client";

/**
 * The Sidebar's *resident* reads (COD-203): the wiki-wide Drift rollup that
 * paints each row's freshness dot, the Planning phase that turns "Plan pages"
 * into "Resume planning →", and whether Consolidation is due.
 *
 * They are separated from forest rendering because their defining problem is
 * not navigation but *residency*: this rail is mounted on every wiki route, so
 * anything it polls, it polls for as long as the app is open. Keeping them here
 * means their cadence can be reasoned about — and tested — without a corpus or
 * a rendered rail in the way.
 */

/**
 * One rollup read paints every page's freshness dot ("Check all", ADR-0002).
 * It is the shared `readDriftRollup`, so the Graph's drift rings, mounted on
 * the same route, ride the same request.
 *
 * The dependency key includes each page's `generatedAt`, not just its slug, so
 * the dots refetch after a *regeneration* too: overwriting a page in place
 * leaves the slug set unchanged but bumps `generated_at`, and a
 * `router.refresh()` re-renders this sidebar from the server layout with the
 * new value. Keying on slug alone left the rail's dot stale while the reader
 * already showed the page as fresh.
 */
export function useResidentDriftSummary(
  pages: readonly PageSummary[],
): Record<string, RefStatus> {
  const [driftBySlug, setDriftBySlug] = useState<Record<string, RefStatus>>({});
  const driftKey = pages.map((p) => `${p.slug}:${p.generatedAt ?? ""}`).join(",");

  useEffect(() => {
    let cancelled = false;
    // A failed rollup leaves the dots as they were: a freshness dot that
    // cannot be computed has nothing better to show than its last answer.
    void readDriftRollup().then((result) => {
      if (!cancelled && result.ok) setDriftBySlug(result.data);
    });
    return () => {
      cancelled = true;
    };
  }, [driftKey]);

  return driftBySlug;
}

/**
 * Whether Consolidation is due — ADR-0015's "surfaced on open".
 *
 * `GET /api/consolidate` answers `status.due`, but it computes the whole
 * enriched proposal to do it (reference-overlap detection across every Page,
 * on top of a routing-map fingerprint check). That is far too expensive to
 * poll on an interval, and it does not need to be: `due` is a function of the
 * Page count against the last-consolidated baseline, so it can only change
 * when one of those two moves.
 *
 * So this fetches on mount and re-reads on exactly the two events that can
 * change the answer:
 *
 *   - the corpus grew or shrank (`pageCount`), which moves the numerator;
 *   - the reader entered or left `/wiki/consolidate`, which is the only place
 *     the baseline is advanced (apply, or "mark consolidated").
 *
 * A failed read leaves the badge off. An unasked-for badge is worse than a
 * missing one in navigational chrome, and the next navigation re-reads.
 */
export function useResidentConsolidationDue(input: {
  pageCount: number;
  onConsolidateRoute: boolean;
}): boolean {
  const { pageCount, onConsolidateRoute } = input;
  const [due, setDue] = useState(false);

  useEffect(() => {
    let cancelled = false;
    // Shared with the Consolidate page's own read, which mounts on the same
    // navigation that flips `onConsolidateRoute`.
    void readConsolidation().then((result) => {
      if (cancelled) return;
      setDue(result.ok && result.data.status?.due === true);
    });
    return () => {
      cancelled = true;
    };
  }, [pageCount, onConsolidateRoute]);

  return due;
}

/**
 * Follow Planning state so the nav button can offer "Resume planning →" when a
 * run is in flight.
 *
 * This rail is resident on every wiki route, so a flat 5s interval would be a
 * request every five seconds for the entire time the app is open — in a
 * background tab, on an idle wiki, forever, to learn "still idle" (AUD-014).
 * Two rules avoid that without losing responsiveness where it matters:
 *
 *   - Nothing polls while the tab is hidden. A hidden tab cannot show the
 *     button, and the state is re-read the moment it comes back.
 *   - Idle backs off to 30s. A run in flight keeps the 5s cadence, because that
 *     is when the answer changes; an idle wiki's only source of change is
 *     another tab or process, which 30s notices soon enough for a nav
 *     affordance.
 *
 * The poll is the shared Planning state feed: on `/wiki/plan` the session
 * rides the same requests (and this rail its full snapshots) instead of the
 * two polling side by side. The feed keeps one request in flight at a time
 * and schedules the next only after the last settles, so a slow response
 * cannot stack requests.
 */
export function useResidentPlanningPhase(): {
  phase: OutlinePhase;
  active: boolean;
} {
  const [phase, setPhase] = useState<OutlinePhase>("idle");

  useEffect(() => {
    const unsubscribe = subscribeOutlineState({
      representation: "phase",
      cadence: (latest) => {
        if (document.hidden) return null;
        return latest !== null && !isTerminal(latest) ? 5_000 : 30_000;
      },
      onUpdate: (update) =>
        setPhase(update.representation === "full" ? update.snapshot.phase : update.phase),
      // A failed check is not worth reporting in navigational chrome; the
      // next one will tell us.
    });
    // Coming back to the tab is the moment the answer is most likely stale.
    const onVisible = () => {
      if (document.hidden) rescheduleOutlineState();
      else void refreshOutlineState();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      unsubscribe();
    };
  }, []);

  return { phase, active: !isTerminal(phase) };
}
