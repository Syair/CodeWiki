"use client";

import { useEffect, useRef, useState } from "react";
import type { PageDriftSummary, RefStatus } from "@/lib/drift/check";
import type { PageSummary } from "@/lib/wiki/page/read";
import type {
  OutlinePhase,
  OutlineStateSnapshot,
} from "@/components/wiki/plan/types";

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

/** Phases in which a Planning run is still working. */
function isPlanningActive(phase: OutlinePhase): boolean {
  return phase !== "idle" && phase !== "summary" && phase !== "error";
}

/**
 * One rollup fetch paints every page's freshness dot ("Check all", ADR-0002).
 *
 * This is the single client-side reader of `/api/drift?all=1`: any other
 * surface that wants per-slug freshness (the Graph's node tint, say) should
 * call this rather than repeating the fetch, since the two would otherwise
 * both run on a route where both are mounted.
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
    // `no-cache` so the route's ETag can answer 304 when nothing has drifted —
    // `no-store` would skip the cache and re-download the whole rollup.
    fetch("/api/drift?all=1", { cache: "no-cache" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { pages: PageDriftSummary[] } | null) => {
        if (cancelled || !d) return;
        const map: Record<string, RefStatus> = {};
        for (const p of d.pages) map[p.slug] = p.state;
        setDriftBySlug(map);
      })
      .catch(() => {});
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
    // `no-cache` rather than `no-store` for the same reason as the drift
    // rollup: an unchanged answer should cost a 304, not a recompute.
    fetch("/api/consolidate", { cache: "no-cache" })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { status?: { due?: boolean } } | null) => {
        if (cancelled) return;
        setDue(body?.status?.due === true);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [pageCount, onConsolidateRoute]);

  return due;
}

/**
 * Poll Planning state so the nav button can offer "Resume planning →" when a
 * run is in flight.
 *
 * This rail is resident on every wiki route, so a flat 5s interval was a
 * request every five seconds for the entire time the app was open — in a
 * background tab, on an idle wiki, forever, to learn "still idle" (AUD-014).
 * Two things fix that without losing responsiveness where it matters:
 *
 *   - Nothing polls while the tab is hidden. A hidden tab cannot show the
 *     button, and the state is re-read the moment it comes back.
 *   - Idle backs off to 30s. A run in flight keeps the 5s cadence, because that
 *     is when the answer changes; an idle wiki's only source of change is
 *     another tab or process, which 30s notices soon enough for a nav
 *     affordance.
 *
 * Both cadences are wall-clock timeouts rather than an interval, so a slow
 * response cannot stack requests.
 */
export function useResidentPlanningPhase(): {
  phase: OutlinePhase;
  active: boolean;
} {
  const [phase, setPhase] = useState<OutlinePhase>("idle");
  const etagRef = useRef<string | null>(null);
  const requestRef = useRef(false);
  const scheduleRef = useRef<(() => void) | null>(null);
  const mountedRef = useRef(false);
  const activeRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = () => {
      if (cancelled || document.hidden) return;
      timer = setTimeout(tick, activeRef.current ? 5_000 : 30_000);
    };
    // A StrictMode replay can leave the first request in flight while the
    // second effect is installed. Its completion hands scheduling to this
    // latest effect instead of stranding the poller.
    scheduleRef.current = schedule;

    const tick = async () => {
      if (cancelled || document.hidden) return;
      if (requestRef.current) return;
      requestRef.current = true;
      try {
        const headers = etagRef.current
          ? { "If-None-Match": etagRef.current }
          : undefined;
        const res = await fetch("/api/outline/state?fields=phase", {
          cache: "no-store",
          ...(headers ? { headers } : {}),
        });
        if (res.status !== 200) return;
        if (!mountedRef.current) return;
        const etag = res.headers.get("ETag");
        if (etag && /^"[^"]+"$/.test(etag)) etagRef.current = etag;
        const data = (await res.json()) as Pick<OutlineStateSnapshot, "phase">;
        if (!mountedRef.current) return;
        activeRef.current = isPlanningActive(data.phase);
        setPhase(data.phase);
      } catch {
        // A failed check is not worth reporting in navigational chrome; the
        // next one will tell us.
      } finally {
        requestRef.current = false;
        if (!cancelled) {
          schedule();
        } else {
          // If StrictMode replaced this effect, let the replacement schedule
          // after this shared request settles. A real unmount clears the ref.
          scheduleRef.current?.();
        }
      }
    };

    // Coming back to the tab is the moment the answer is most likely stale.
    const onVisible = () => {
      clearTimeout(timer);
      if (document.hidden) return;
      void tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    void tick();

    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (scheduleRef.current === schedule) scheduleRef.current = null;
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  return { phase, active: isPlanningActive(phase) };
}
