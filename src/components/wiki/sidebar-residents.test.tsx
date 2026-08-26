import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode, type PropsWithChildren } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { PageSummary } from "@/lib/wiki/read";
import {
  useResidentDriftSummary,
  useResidentPlanningPhase,
} from "./sidebar-residents";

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
let hidden: boolean;

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });

beforeEach(() => {
  requests = [];
  driftBody = { pages: [{ slug: "alpha", state: "stale" }] };
  phaseBody = { phase: "idle" };
  hidden = false;
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => hidden,
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    if (url.startsWith("/api/drift")) return json(driftBody);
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
    expect(result.current).toEqual({ alpha: "stale" });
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

  it("leaves the dots blank when the rollup fails rather than reporting it", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("offline");
    });
    const { result } = renderHook(() => useResidentDriftSummary([page("alpha")]));
    await flush();
    expect(result.current).toEqual({});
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
