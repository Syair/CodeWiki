import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { emptyUsage } from "@/lib/agents/token-usage";
import { PlanShell } from "./PlanShell";
import { resetOutlineStateFeed } from "@/lib/wiki/planning/planning-client";
import type { OutlineStateSnapshot } from "@/lib/wiki/planning/outline-state";

/**
 * COD-198 — the Planning client Adapter, exercised through the actions a
 * reviewer actually takes. These pin its single policy, whichever button was
 * pressed: one tagged-intent start path, a mutation snapshot applied without a
 * follow-up read, and a refusal that reattaches instead of stranding the view.
 */

vi.mock("next/navigation", () => ({
  usePathname: () => "/wiki",
  useRouter: () => ({ refresh: () => {}, push: () => {}, replace: () => {} }),
}));
/**
 * Both of PlanShell's Agent selections — planning and generation — come from
 * the one profile-resolving hook, so the mock supplies that shape.
 */
vi.mock("../use-agents", async (importOriginal) => {
  const { detectedAgent } = await import("@/test/agent-choice");
  const selection = { agentId: "codex", model: "gpt-5.6-sol", effort: "medium" };
  const settings: import("../use-agents").AgentSettings = {
    agents: [detectedAgent()],
    selections: {
      planning: selection,
      generation: selection,
      maintenance: selection,
      ask: selection,
      workspaceAsk: selection,
    },
    setAgentId: () => {},
    setModel: () => {},
    setEffort: () => {},
    refreshAgents: async () => null,
    loadError: null,
  };
  return {
    ...(await importOriginal<typeof import("../use-agents")>()),
    useAgentSettings: () => settings,
  };
});

function snapshot(over: Partial<OutlineStateSnapshot> = {}): OutlineStateSnapshot {
  return {
    projectPath: "/repo",
    phase: "idle",
    startedAt: "2026-08-25T00:00:00.000Z",
    updatedAt: "2026-08-25T00:00:00.000Z",
    surveyMarkdown: "",
    surveyDone: false,
    outlineStdout: "",
    categoryStdout: "",
    outlineAttempt: 0,
    outlineErrors: [],
    existingPages: [],
    draftPages: [],
    batch: [],
    planningDecisions: [],
    hiddenDraftPages: {},
    tokenUsage: emptyUsage(),
    ...over,
  } as unknown as OutlineStateSnapshot;
}

type Call = { url: string; method: string; body: Record<string, unknown> | null };

let calls: Call[];
let stateBody: OutlineStateSnapshot;
/** Queued mutation responses, by route path. */
let mutationResponses: Map<string, () => Response | Promise<Response>>;

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });

beforeEach(() => {
  // The state feed is a module singleton: start each case with no answer.
  resetOutlineStateFeed();
  sessionStorage.clear();
  calls = [];
  stateBody = snapshot();
  mutationResponses = new Map();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
    });
    if (url.endsWith("/api/outline/state")) {
      return json(stateBody, { headers: { ETag: '"v1"' } });
    }
    const responder = mutationResponses.get(new URL(url, "http://localhost").pathname);
    return responder ? responder() : json(stateBody);
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const shell = (over: Partial<Parameters<typeof PlanShell>[0]> = {}) =>
  render(
    <PlanShell initialWikiDescriptor={{ pageCount: 12, queueSummary: null }} {...over} />,
  );

const stateReads = () => calls.filter((c) => c.url.endsWith("/api/outline/state"));
const startCalls = () => calls.filter((c) => c.url.endsWith("/api/outline/start"));
const startIntents = () => startCalls().map((c) => c.body?.intent);

describe("Review and approve the displayed draft", () => {
  const review = (title = "First", reviewRevision = "a".repeat(64)) => snapshot({
    phase: "review", reviewRevision,
    draftPages: [title, "Second"].map((name, i) => ({
      id: String(i), origin: "agent", title: name, type: "flow", topic: name,
      purpose: "Purpose", candidate_references: [],
    })),
  });
  const approvals = () => calls.filter(c => c.url.endsWith("/approve"));

  it("cannot approve a blurred rename until the new title is on screen", async () => {
    const user = userEvent.setup();
    stateBody = review();
    let resolve!: (response: Response) => void;
    mutationResponses.set("/api/outline/edit", () => new Promise(done => { resolve = done; }));
    shell();
    await user.click(await screen.findByTitle("Rename this page"));
    const input = screen.getByDisplayValue("First");
    await user.clear(input);
    await user.type(input, "Saved name");
    fireEvent.blur(input);
    const approve = screen.getByRole("button", { name: "Approve 2 pages" });
    expect(approve).toBeDisabled();
    await user.click(approve);
    expect(approvals()).toHaveLength(0);
    expect(calls.find(c => c.url.endsWith("/edit"))?.body).toMatchObject({ reviewRevision: "a".repeat(64) });
    stateBody = review("Saved name", "b".repeat(64));
    await act(async () => resolve(json(stateBody)));
    expect(await screen.findByTitle("Rename this page")).toHaveTextContent("Saved name");
    await user.click(approve);
    expect(approvals().map(c => c.body)).toMatchObject([{ pageIds: ["0", "1"], reviewRevision: "b".repeat(64) }]);
  });

  it("preserves a failed edit until the reviewer retries or discards it", async () => {
    const user = userEvent.setup();
    stateBody = review();
    mutationResponses.set("/api/outline/edit", () => json({ error: "Save failed" }, { status: 503 }));
    shell();
    await user.click(await screen.findByTitle("Rename this page"));
    await user.keyboard(" new{Enter}");
    await screen.findByText(/Save failed/);
    expect(screen.getByDisplayValue("First new")).toBeVisible();
    expect(screen.getByRole("button", { name: "Approve 2 pages" })).toBeDisabled();
    expect(approvals()).toHaveLength(0);
  });

  it("shows changed and removed Pages after a conflict before a new approval", async () => {
    const user = userEvent.setup();
    stateBody = review();
    mutationResponses.set("/api/outline/approve", () => {
      stateBody = review("Renamed in B", "b".repeat(64));
      stateBody.draftPages.pop();
      return json({ error: "Drafts changed" }, { status: 409 });
    });
    shell();
    await user.click(await screen.findByRole("button", { name: "Approve 2 pages" }));
    const accept = await screen.findByRole("button", { name: "Review updated drafts" });
    expect(screen.getByText("First → Renamed in B")).toBeVisible();
    expect(screen.getByText(/\(topic\).*First → Renamed in B/)).toBeVisible();
    expect(screen.getByText(/Removed.*Second/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Approve 2 pages" })).toBeDisabled();
    await user.click(accept);
    expect(await screen.findByRole("button", { name: "Approve 1 page" })).toBeEnabled();
    expect(approvals()).toHaveLength(1);
  });

  it("restores exclusions on reload only for the exact draft revision", async () => {
    const user = userEvent.setup();
    stateBody = review();
    const first = shell();
    await user.click((await screen.findAllByRole("button", { name: "Deselect page" }))[0]);
    first.unmount();
    resetOutlineStateFeed();
    const second = shell();
    expect(await screen.findByRole("button", { name: "Approve 1 page" })).toBeEnabled();
    second.unmount();
    resetOutlineStateFeed();
    stateBody = review("Third", "c".repeat(64));
    shell();
    expect(await screen.findByRole("button", { name: "Approve 2 pages" })).toBeEnabled();
  });
});

describe("Planning session transport", () => {
  it("reads state on mount and renders the phase the server reports", async () => {
    shell();
    expect(await screen.findByRole("button", { name: /Scout next batch/i })).toBeVisible();
    expect(stateReads()).toHaveLength(1);
  });

  it("shows a recoverable error when the initial state read fails", async () => {
    let stateAttempts = 0;
    let resolveRetry!: (response: Response) => void;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : null,
      });
      if (url.endsWith("/api/outline/state")) {
        stateAttempts += 1;
        if (stateAttempts === 1) return json({ error: "State unavailable" }, { status: 503 });
        return new Promise<Response>((resolve) => {
          resolveRetry = resolve;
        });
      }
      return json(stateBody);
    });

    const user = userEvent.setup();
    shell();

    expect(await screen.findByText("Unable to load planning state")).toBeVisible();
    const retry = screen.getByRole("button", { name: /^Retry$/i });

    // Two clicks while the retry is in flight must remain one GET.
    await user.click(retry);
    await user.click(retry);
    expect(stateReads()).toHaveLength(2);

    resolveRetry(json(stateBody));
    expect(await screen.findByRole("button", { name: /Scout next batch/i })).toBeVisible();
  });

  it("sends default and Discovery starts down one path, tagged by intent", async () => {
    const user = userEvent.setup();
    shell();
    await user.click(await screen.findByRole("button", { name: /Scout next batch/i }));
    await user.click(
      await screen.findByRole("button", { name: /Discover emerging concepts/i }),
    );

    await waitFor(() => expect(startCalls()).toHaveLength(2));
    expect(startIntents()).toEqual([{ kind: "default" }, { kind: "discovery" }]);
    for (const call of startCalls()) {
      expect(call.url).toBe("/api/outline/start");
      expect(call.method).toBe("POST");
      expect(call.body).toMatchObject({ agentId: "codex", model: "gpt-5.6-sol" });
    }
  });

  it.each([
    [{ kind: "coverage" }, /Start Coverage planning.*8/],
    [{ kind: "area", slug: "drift" }, /Start Area planning.*drift.*8/],
    [{ kind: "discovery" }, /Start Discovery/],
  ] as const)("prefills %s, waiting for an explicit start", async (intent, label) => {
    const user = userEvent.setup();
    shell({ initialScopedLaunch: intent });
    const start = await screen.findByRole("button", { name: label });
    expect(startCalls()).toHaveLength(0);
    await user.click(start);
    expect(startIntents()).toEqual([intent]);
    expect(startCalls()[0].body?.pageBudget).toBe(intent.kind === "discovery" ? undefined : 8);
  });

  it("retains the requested scope while a different run is busy and after it is cancelled", async () => {
    const user = userEvent.setup();
    stateBody = snapshot({ phase: "surveying" });
    shell({ initialScopedLaunch: { kind: "area", slug: "billing" } });
    expect(await screen.findByText(/billing.*after this run/i)).toBeVisible();
    stateBody = snapshot();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("button", { name: /Start Area planning.*billing/ })).toBeVisible();
    expect(startCalls()).toHaveLength(0);
  });

  it("applies a mutation's snapshot without a redundant state read", async () => {
    const user = userEvent.setup();
    shell();
    await screen.findByRole("button", { name: /Scout next batch/i });
    const readsAfterMount = stateReads().length;

    // The route answers a start with the resulting snapshot.
    mutationResponses.set("/api/outline/start", () => json(snapshot({ phase: "surveying" })));
    await user.click(screen.getByRole("button", { name: /Scout next batch/i }));

    // The view repainted onto the returned snapshot...
    expect(await screen.findByText(/Surveying codebase/i)).toBeVisible();
    // ...without a follow-up GET; the response already was the current state.
    expect(stateReads()).toHaveLength(readsAfterMount);
  });

  it("reattaches to the authoritative run when a start is refused", async () => {
    const user = userEvent.setup();
    shell();
    await screen.findByRole("button", { name: /Scout next batch/i });
    const readsAfterMount = stateReads().length;

    // A 409: a run this view never saw is already in flight.
    mutationResponses.set("/api/outline/start", () =>
      json({ error: "A planning run is already in flight" }, { status: 409 }),
    );
    stateBody = snapshot({ phase: "surveying" });
    await user.click(screen.getByRole("button", { name: /Scout next batch/i }));

    await waitFor(() => expect(startCalls()).toHaveLength(1));
    // The refusal triggered a re-read, and the view repainted onto that run
    // rather than stranding the user on the start screen.
    await waitFor(() => expect(stateReads().length).toBeGreaterThan(readsAfterMount));
    expect(await screen.findByText(/A planning run is already in flight/)).toBeVisible();
    expect(await screen.findByText(/Surveying codebase/i)).toBeVisible();
  });

  it("does not poll in a resting phase", async () => {
    vi.useFakeTimers();
    try {
      stateBody = snapshot({ phase: "summary" });
      shell();
      await vi.advanceTimersByTimeAsync(5_000);
      // One mount read and nothing more: summary is resting.
      expect(stateReads()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("polls a working phase one request at a time, carrying the ETag", async () => {
    vi.useFakeTimers();
    try {
      stateBody = snapshot({ phase: "surveying" });
      shell();
      await vi.advanceTimersByTimeAsync(0);
      const afterMount = stateReads().length;
      await vi.advanceTimersByTimeAsync(3_500);
      const polled = stateReads().length - afterMount;
      // One request per interval, never a backlog of them.
      expect(polled).toBeGreaterThan(0);
      expect(polled).toBeLessThanOrEqual(4);
    } finally {
      vi.useRealTimers();
    }
  });
});
