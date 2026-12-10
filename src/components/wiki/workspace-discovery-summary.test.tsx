import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";

vi.mock("next/navigation", () => ({ usePathname: () => "/w/ws", useRouter: () => ({ refresh: vi.fn() }) }));

import { SUMMARY_REVALIDATE_MS, WorkspaceDiscoverySummary } from "./workspace-discovery-summary";

type Row = { committable: boolean };

/** A Relationship discovery run of `workspaceId`, as the run endpoint answers it. */
function run(workspaceId: string, phase: "running" | "complete", rows: Row[] | null) {
  return {
    id: `run-of-${workspaceId}`,
    workspaceId,
    phase,
    step: phase === "running" ? "evaluating" : "finished",
    agent: { id: "deepseek", model: null, effort: null },
    startedAt: "",
    updatedAt: "",
    lastActivityAt: "",
    heartbeatAt: "",
    usage: { requests: 0, calls: 0 },
    diagnostics: {},
    proposal: rows === null ? null : { workspaceRevision: "none", rows },
  };
}

function stub(held: unknown) {
  const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () =>
    Response.json({ run: held }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("WorkspaceDiscoverySummary", () => {
  it("says a proposal waits for review, how many are ready to approve, and sends the reader to the map's review", async () => {
    const fetchMock = stub(run("ws", "complete", [{ committable: true }, { committable: false }]));
    render(<WorkspaceDiscoverySummary workspaceId="ws" />);

    expect(await screen.findByRole("status")).toHaveTextContent(
      "2 discovered candidates wait for your review, 1 ready to approve.",
    );
    expect(screen.getByText("Nothing is written to the Workspace until you approve candidates.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Review it on the Feature map" })).toHaveAttribute(
      "href",
      "/w/ws/map#relationship-discovery",
    );
    // It reads the run, and approves, discards or starts nothing.
    expect(fetchMock.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
  });

  it("says a run is working", async () => {
    stub(run("ws", "running", null));
    render(<WorkspaceDiscoverySummary workspaceId="ws" />);
    expect(await screen.findByRole("status")).toHaveTextContent("Relationship discovery is running.");
    expect(screen.getByRole("link", { name: "Follow it on the Feature map" })).toBeTruthy();
  });

  it("draws nothing with no run, a finished run with no proposal or no candidate, or another Workspace's run", async () => {
    for (const held of [
      null,
      run("ws", "complete", null),
      // A scan that found nothing still publishes a proposal: there is nothing in it to review.
      run("ws", "complete", []),
      run("other", "complete", [{ committable: true }]),
    ]) {
      const fetchMock = stub(held);
      const { container, unmount } = render(<WorkspaceDiscoverySummary workspaceId="ws" />);
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      expect(container).toBeEmptyDOMElement();
      unmount();
    }
  });
});

/** The run endpoint answering `answers` in turn, the last one from then on. */
function sequence(...answers: unknown[]) {
  let index = 0;
  const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () =>
    Response.json({ run: answers[Math.min(index++, answers.length - 1)] }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("WorkspaceDiscoverySummary while the Overview stays open", () => {
  it("asks again while a proposal waits, and clears once the server no longer holds it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fetchMock = sequence(run("ws", "complete", [{ committable: true }]), null);
    render(<WorkspaceDiscoverySummary workspaceId="ws" />);
    expect(await screen.findByRole("status")).toHaveTextContent("1 discovered candidate waits for your review");

    // Discarded or approved in another tab: the next read answers with no run.
    await vi.advanceTimersByTimeAsync(SUMMARY_REVALIDATE_MS);
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(fetchMock.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
  });

  it("asks again when the window regains focus, and shows a run started elsewhere", async () => {
    const fetchMock = sequence(null, run("ws", "running", null));
    const { container } = render(<WorkspaceDiscoverySummary workspaceId="ws" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(container).toBeEmptyDOMElement();

    window.dispatchEvent(new Event("focus"));
    expect(await screen.findByRole("status")).toHaveTextContent("Relationship discovery is running.");
  });

  it("reads a response with no run in it as no run, without throwing", async () => {
    const fetchMock = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(<WorkspaceDiscoverySummary workspaceId="ws" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(container).toBeEmptyDOMElement();
  });

  it("keeps what it last read through a failed read", async () => {
    let fail = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => (fail ? new Response("down", { status: 503 }) : Response.json({ run: run("ws", "complete", [{ committable: true }]) }))),
    );
    render(<WorkspaceDiscoverySummary workspaceId="ws" />);
    expect(await screen.findByRole("status")).toBeTruthy();
    fail = true;
    window.dispatchEvent(new Event("focus"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByRole("status")).toHaveTextContent("1 discovered candidate waits for your review");
  });
});

/** A run endpoint that answers each read only when the test says so, in any order. */
function deferred() {
  const answers: ((body: unknown) => void)[] = [];
  const fetchMock = vi.fn(
    () => new Promise<Response>((resolve) => answers.push((body) => resolve(Response.json(body)))),
  );
  vi.stubGlobal("fetch", fetchMock);
  /** Answer read `index` (0-based) with `body`, and let the card render what follows. */
  const answer = async (index: number, body: unknown) => {
    await act(async () => {
      answers[index]!(body);
      await vi.advanceTimersByTimeAsync(0);
    });
  };
  return { fetchMock, answer };
}

let hidden = false;
const visibility = (value: boolean) => {
  hidden = value;
  document.dispatchEvent(new Event("visibilitychange"));
};

// Review finding 4 of PR #216, second pass: overlapping reads and their timers.
describe("WorkspaceDiscoverySummary with overlapping reads", () => {
  const PROPOSAL = run("ws", "complete", [{ committable: true }]);

  afterEach(() => {
    hidden = false;
  });

  it("lets only the newest of overlapping reads answer, and keeps one timer, none after the Overview leaves", async () => {
    vi.useFakeTimers();
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    const { fetchMock, answer } = deferred();
    const { unmount } = render(<WorkspaceDiscoverySummary workspaceId="ws" />);
    await answer(0, { run: PROPOSAL });
    expect(screen.getByRole("status")).toHaveTextContent("1 discovered candidate waits for your review");

    // Focus, then the tab shown again: two reads overlap, the second the newer.
    act(() => {
      window.dispatchEvent(new Event("focus"));
      visibility(false);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await answer(2, { run: null });
    expect(screen.queryByRole("status")).toBeNull();
    // The older read answers last, with the proposal discarded since: it changes nothing.
    await answer(1, { run: PROPOSAL });
    expect(screen.queryByRole("status")).toBeNull();

    // Only the newest read scheduled the next one.
    await act(() => vi.advanceTimersByTimeAsync(SUMMARY_REVALIDATE_MS));
    expect(fetchMock).toHaveBeenCalledTimes(4);
    unmount();
    await act(() => vi.advanceTimersByTimeAsync(SUMMARY_REVALIDATE_MS * 3));
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("asks nothing while the tab is hidden, and asks again once it is shown", async () => {
    vi.useFakeTimers();
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    const { fetchMock, answer } = deferred();
    render(<WorkspaceDiscoverySummary workspaceId="ws" />);
    await answer(0, { run: PROPOSAL });

    act(() => visibility(true));
    act(() => window.dispatchEvent(new Event("focus")));
    await act(() => vi.advanceTimersByTimeAsync(SUMMARY_REVALIDATE_MS * 3));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    act(() => visibility(false));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("lets a read in flight when the tab is hidden go, so it neither updates the card nor polls", async () => {
    vi.useFakeTimers();
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    const { fetchMock, answer } = deferred();
    render(<WorkspaceDiscoverySummary workspaceId="ws" />);
    act(() => visibility(true));
    await answer(0, { run: PROPOSAL });
    expect(screen.queryByRole("status")).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(SUMMARY_REVALIDATE_MS * 3));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
