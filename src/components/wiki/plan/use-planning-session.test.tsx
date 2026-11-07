import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetOutlineStateFeed } from "@/lib/wiki/planning/planning-client";
import { useResidentPlanningPhase } from "../sidebar-residents";
import { usePlanningSession } from "./use-planning-session";

/**
 * When the Planning session asks the server for state (COD-198). It follows a
 * working run every second, rests when no Agent works — `review` included,
 * where the wait is human and the person's own edits answer with the new
 * state — and shares one request stream with the Sidebar's resident poll.
 */

let phase: string;
let reads: string[];

beforeEach(() => {
  resetOutlineStateFeed();
  vi.useFakeTimers();
  phase = "idle";
  reads = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    reads.push(url);
    const body = url.endsWith("?fields=phase") ? { phase } : { phase, draftPages: [] };
    return new Response(JSON.stringify(body), { headers: { ETag: `"${phase}"` } });
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const settle = () => act(() => vi.advanceTimersByTimeAsync(0));
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe("usePlanningSession polling", () => {
  it("shows a mutation failure before its delayed recovery read settles", async () => {
    const { result } = renderHook(() => usePlanningSession());
    await settle();
    let release!: (response: Response) => void;
    const recovery = new Promise<Response>((resolve) => { release = resolve; });
    vi.stubGlobal("fetch", (_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "POST"
        ? Promise.resolve(Response.json({ error: "Already running" }, { status: 409 }))
        : recovery,
    );
    let finished = false;
    let mutation!: Promise<boolean>;
    await act(async () => {
      mutation = result.current.cancel().then((accepted) => { finished = true; return accepted; });
    });
    expect(result.current.error).toBe("Already running");
    expect(finished).toBe(false);
    await act(async () => {
      release(Response.json({ phase: "batching", draftPages: [] }));
      expect(await mutation).toBe(false);
    });
    expect(result.current.state?.phase).toBe("batching");
  });

  it("follows a working run every second", async () => {
    phase = "batching";
    const { result } = renderHook(() => usePlanningSession());
    await settle();
    expect(result.current.state?.phase).toBe("batching");
    expect(reads).toHaveLength(1);

    await wait(3_000);
    expect(reads).toHaveLength(4);
  });

  it("sends no request while the run waits in review", async () => {
    phase = "review";
    const { result } = renderHook(() => usePlanningSession());
    await settle();
    expect(result.current.state?.phase).toBe("review");

    await wait(60_000);
    expect(reads).toHaveLength(1);
  });

  it("stops once a working run reaches review", async () => {
    phase = "outlining";
    renderHook(() => usePlanningSession());
    await settle();
    phase = "review";
    await wait(1_000);
    expect(reads).toHaveLength(2);

    await wait(30_000);
    expect(reads).toHaveLength(2);
  });

  it("shares one request stream with the Sidebar's resident poll", async () => {
    phase = "batching";
    const { result } = renderHook(() => ({
      session: usePlanningSession(),
      resident: useResidentPlanningPhase(),
    }));
    await settle();
    expect(result.current.resident).toEqual({ phase: "batching", active: true });
    // One read on mount serves both: the session's full snapshot carries the
    // phase the rail shows.
    expect(reads).toEqual(["/api/outline/state"]);

    await wait(5_000);
    // The session's 1s cadence, never doubled by the rail's 5s one.
    expect(reads).toHaveLength(6);
    expect(reads.every((url) => url === "/api/outline/state")).toBe(true);
  });
});
