import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode, type PropsWithChildren } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { PageSummary } from "@/lib/wiki/store/read";
import {
  useResidentConsolidationDue,
  useResidentDriftSummary,
  useResidentPlanningPhase,
} from "./sidebar-residents";
import { resetOutlineStateFeed } from "@/lib/wiki/planning/planning-client";

/**
 * COD-203 — the Sidebar's resident reads, without a rail around them. Their
 * defining problem is residency: this component is mounted on every wiki
 * route, so whatever it polls, it polls for as long as the app is open. That
 * is testable on its own, and it should be.
 */

const page = (slug: string, generatedAt: string | null = null): PageSummary =>
  ({ id: slug, slug, title: slug, type: "module", parent: null, generatedAt }) as PageSummary;

let requests: string[];
let driftBody: { pages: { slug: string; state: string }[] };
let phaseBody: { phase: string };
let consolidateBody: unknown;
let hidden: boolean;

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });

beforeEach(() => {
  // The state feed is a module singleton: start each case with no answer.
  resetOutlineStateFeed();
  requests = [];
  driftBody = { pages: [{ slug: "alpha", state: "stale" }] };
  phaseBody = { phase: "idle" };
  hidden = false;
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => hidden,
  });
  consolidateBody = { status: { due: false } };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    if (url.startsWith("/api/drift")) return json(driftBody);
    if (url.startsWith("/api/consolidate")) return json(consolidateBody);
    return json(phaseBody, { headers: { ETag: '"p1"' } });
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
};

describe("useResidentDriftSummary", () => {
  it("paints every page's freshness from one rollup fetch", async () => {
    const { result } = renderHook(() => useResidentDriftSummary([page("alpha")]));
    await flush();
    expect(result.current.states).toEqual({ alpha: "stale" });
    expect(requests.filter((u) => u.startsWith("/api/drift"))).toHaveLength(1);
  });

  it("refetches when a page is regenerated in place, not just renamed", async () => {
    const { rerender } = renderHook(
      ({ pages }: { pages: PageSummary[] }) => useResidentDriftSummary(pages),
      { initialProps: { pages: [page("alpha", "2026-01-01")] } },
    );
    await flush();
    expect(requests).toHaveLength(1);

    // Same slug set, new `generated_at`: overwriting a page in place must move
    // the dot, which keying on slug alone missed.
    rerender({ pages: [page("alpha", "2026-02-02")] });
    await flush();
    expect(requests).toHaveLength(2);

    // An unrelated re-render with identical inputs must not refetch.
    rerender({ pages: [page("alpha", "2026-02-02")] });
    await flush();
    expect(requests).toHaveLength(2);
  });

  it("leaves the dots blank and offers a retry after a failed read", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("offline");
    });
    const { result } = renderHook(() => useResidentDriftSummary([page("alpha")]));
    await flush();
    expect(result.current).toMatchObject({ states: {}, failed: true });
  });
});

describe("useResidentPlanningPhase", () => {
  const phaseReads = () => requests.filter((u) => u.startsWith("/api/outline/state"));

  it("reports the server's phase and whether a run is working", async () => {
    phaseBody = { phase: "batching" };
    const { result } = renderHook(() => useResidentPlanningPhase());
    await flush();
    expect(result.current).toEqual({ phase: "batching", active: true });
  });

  it("continues polling when StrictMode replays an effect around a deferred read", async () => {
    vi.useFakeTimers();
    phaseBody = { phase: "batching" };
    let phaseRequests = 0;
    let resolveFirst!: (response: Response) => void;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url.startsWith("/api/drift")) return json(driftBody);
      phaseRequests += 1;
      if (phaseRequests === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return json(phaseBody, { headers: { ETag: '"p1"' } });
    });

    const wrapper = ({ children }: PropsWithChildren) => (
      <StrictMode>{children}</StrictMode>
    );
    const { result } = renderHook(() => useResidentPlanningPhase(), { wrapper });
    await vi.advanceTimersByTimeAsync(0);
    expect(phaseReads()).toHaveLength(1);

    resolveFirst(json(phaseBody, { headers: { ETag: '"p1"' } }));
    await flush();
    expect(result.current).toEqual({ phase: "batching", active: true });

    // The second effect owns the next schedule; a cancelled first effect must
    // not strand the resident poller after the deferred request settles.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(phaseReads()).toHaveLength(2);
  });

  it("treats resting phases as inactive", async () => {
    phaseBody = { phase: "summary" };
    const { result } = renderHook(() => useResidentPlanningPhase());
    await flush();
    expect(result.current.active).toBe(false);
  });

  // The whole point of the backoff: an idle wiki in a background tab must not
  // pay a request every few seconds for the lifetime of the app (AUD-014).
  it("backs an idle wiki off to the slow cadence", async () => {
    vi.useFakeTimers();
    renderHook(() => useResidentPlanningPhase());
    await vi.advanceTimersByTimeAsync(0);
    expect(phaseReads()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(6_000);
    expect(phaseReads()).toHaveLength(1); // still inside the 30s idle window
    await vi.advanceTimersByTimeAsync(25_000);
    expect(phaseReads()).toHaveLength(2);
  });

  it("keeps the fast cadence while a run is in flight", async () => {
    vi.useFakeTimers();
    phaseBody = { phase: "batching" };
    renderHook(() => useResidentPlanningPhase());
    await vi.advanceTimersByTimeAsync(0);
    const afterMount = phaseReads().length;

    await vi.advanceTimersByTimeAsync(11_000);
    expect(phaseReads().length).toBeGreaterThan(afterMount);
  });

  it("stops polling while the tab is hidden and re-reads on return", async () => {
    vi.useFakeTimers();
    renderHook(() => useResidentPlanningPhase());
    await vi.advanceTimersByTimeAsync(0);
    const afterMount = phaseReads().length;

    hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(phaseReads()).toHaveLength(afterMount);

    // Coming back is the moment the answer is most likely stale.
    hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(phaseReads().length).toBe(afterMount + 1);
  });

  it("stops polling once the rail unmounts", async () => {
    vi.useFakeTimers();
    const { unmount } = renderHook(() => useResidentPlanningPhase());
    await vi.advanceTimersByTimeAsync(0);
    const afterMount = phaseReads().length;

    unmount();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(phaseReads()).toHaveLength(afterMount);
  });
});

/**
 * There is no daemon to run consolidation, so a due one only ever reaches
 * the user through chrome that is mounted on every route. `GET /api/consolidate`
 * computes the whole enriched proposal to answer `status.due`, which is why
 * these cases are about *when* it is read, not only what it returns.
 */
describe("useResidentConsolidationDue", () => {
  const consolidateReads = () =>
    requests.filter((u) => u.startsWith("/api/consolidate"));

  it("reports the route's due flag from a single read", async () => {
    consolidateBody = { status: { due: true, sinceCount: 7, threshold: 5 } };
    const { result } = renderHook(() =>
      useResidentConsolidationDue({ pageCount: 12, onConsolidateRoute: false }),
    );
    await flush();
    expect(result.current).toBe(true);
    expect(consolidateReads()).toHaveLength(1);
  });

  it("stays quiet when nothing has accumulated", async () => {
    consolidateBody = { status: { due: false } };
    const { result } = renderHook(() =>
      useResidentConsolidationDue({ pageCount: 3, onConsolidateRoute: false }),
    );
    await flush();
    expect(result.current).toBe(false);
  });

  // The whole reason this is not on an interval: the read is expensive, and
  // `due` can only move when the corpus or the baseline does.
  it("re-reads when the corpus grows, and not on an unrelated re-render", async () => {
    consolidateBody = { status: { due: true } };
    const { rerender } = renderHook(
      (props: { pageCount: number; onConsolidateRoute: boolean }) =>
        useResidentConsolidationDue(props),
      { initialProps: { pageCount: 4, onConsolidateRoute: false } },
    );
    await flush();
    expect(consolidateReads()).toHaveLength(1);

    rerender({ pageCount: 4, onConsolidateRoute: false });
    await flush();
    expect(consolidateReads()).toHaveLength(1);

    rerender({ pageCount: 9, onConsolidateRoute: false });
    await flush();
    expect(consolidateReads()).toHaveLength(2);
  });

  // Consolidate is the one route that advances the baseline (apply, or
  // "mark consolidated"), so entering and leaving it are the other two moments
  // the answer can change.
  it("re-reads when the reader enters and leaves the Consolidate route", async () => {
    consolidateBody = { status: { due: true } };
    const { rerender } = renderHook(
      (props: { pageCount: number; onConsolidateRoute: boolean }) =>
        useResidentConsolidationDue(props),
      { initialProps: { pageCount: 9, onConsolidateRoute: false } },
    );
    await flush();
    expect(consolidateReads()).toHaveLength(1);

    rerender({ pageCount: 9, onConsolidateRoute: true });
    await flush();
    expect(consolidateReads()).toHaveLength(2);

    consolidateBody = { status: { due: false } };
    rerender({ pageCount: 9, onConsolidateRoute: false });
    await flush();
    expect(consolidateReads()).toHaveLength(3);
  });

  it("leaves the badge off when the read fails rather than reporting it", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("offline");
    });
    const { result } = renderHook(() =>
      useResidentConsolidationDue({ pageCount: 12, onConsolidateRoute: false }),
    );
    await flush();
    expect(result.current).toBe(false);
  });
});
