import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MapRunSnapshot } from "@/lib/wiki/map-generation/map-run";
import type { DraftFeature } from "@/lib/wiki/map-integrator/draft";
import { MapGenerationPanel } from "./map-generation-panel";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock("next/navigation", () => ({ usePathname: () => "/wiki", useRouter: () => router }));
vi.mock("@/components/wiki/agent-model-control", () => ({
  AgentModelBadge: ({ prefix }: { prefix: string }) => <span>{prefix} model</span>,
}));
vi.mock("@/components/wiki/use-agents", async () => {
  const { stubAgentChoice } = await import("@/test/agent-choice");
  return {
    useAgents: () => stubAgentChoice({ selection: { model: "gpt-5.6-sol", effort: "medium" } }),
  };
});

const NOW = "2026-11-18T00:00:00.000Z";

function feature(key: string): DraftFeature {
  return {
    ref: { kind: "new", key },
    name: `Feature ${key}`,
    userGoal: `Goal of ${key}.`,
    actor: "A reader",
    expectedOutcome: "Outcome.",
    boundary: "Boundary.",
    nonGoals: [],
    domain: null,
    evidence: [{ kind: "symbol", path: "src/search.ts", symbol: "searchWiki" }],
    pages: [],
    stateCharts: { applicability: "undetermined", reason: "Not examined." },
    verify: true,
    replaces: [],
  };
}

function snapshot(overrides: Partial<MapRunSnapshot> = {}): MapRunSnapshot {
  return {
    id: "feature-map-generation-1",
    projectPath: "C:/repo",
    phase: "running",
    agent: { id: "codex", model: "gpt-5.6-sol", effort: "medium" },
    startedAt: NOW,
    updatedAt: NOW,
    lastActivityAt: NOW,
    heartbeatAt: NOW,
    trigger: "bootstrap",
    step: "proposing",
    usage: { calls: 1, promptTokens: 900, outputTokens: 300 },
    baseRevision: "none",
    collected: { checked: ["README.md"], limits: [] },
    proposal: null,
    ...overrides,
  };
}

const review = snapshot({
  phase: "complete",
  step: "review",
  proposal: {
    draft: {
      appScope: "A small app.",
      checkedScope: ["README.md"],
      unknowns: ["Whether there is a CLI."],
      featureDomains: [],
      features: [feature("search"), feature("sign-in")],
      removedFeatures: [],
      removedFeatureDomains: [],
    },
    addedFeatures: ["search", "sign-in"],
    judgments: [],
    droppedReferences: [{ feature: "Feature ghost", reference: "src/nowhere.ts#nothing", reason: "No such file." }],
    droppedFeatures: [{ key: "ghost", name: "Feature ghost", reason: "None of its References resolves." }],
    chartBudget: { limit: 3, proposed: 0, deferred: [] },
  },
});

/**
 * The two endpoints as the panel sees them. GET reports what the store
 * holds, POST to the run starts one that has settled by the first poll, and
 * POST to the decision answers `decision`.
 */
function stubEndpoints(options: {
  existing?: MapRunSnapshot | null;
  terminal?: MapRunSnapshot;
  decision?: { status: number; body: unknown };
}) {
  let held = options.existing ?? null;
  const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
    async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/decision")) {
        const decision = options.decision ?? { status: 200, body: {} };
        return Response.json(decision.body, { status: decision.status });
      }
      if (method === "POST") {
        held = options.terminal ?? snapshot();
        return Response.json(snapshot(), { status: 202 });
      }
      if (method === "DELETE") {
        held = snapshot({ phase: "cancelled" });
        return Response.json({ run: held });
      }
      return Response.json({ run: held });
    },
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const bodyOf = (call: [RequestInfo | URL, RequestInit?]) => JSON.parse(String(call[1]?.body));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  router.refresh.mockReset();
});

describe("MapGenerationPanel", () => {
  it("names the action by the path and by whether a map exists", () => {
    stubEndpoints({});
    const { rerender } = render(<MapGenerationPanel trigger="bootstrap" hasMap={false} />);
    expect(screen.getByRole("button", { name: "Generate the Feature map" })).toBeEnabled();

    rerender(<MapGenerationPanel trigger="bootstrap" hasMap />);
    expect(screen.getByRole("button", { name: "Extend the Feature map" })).toBeInTheDocument();

    rerender(<MapGenerationPanel trigger="discovery" hasMap />);
    expect(screen.getByRole("button", { name: "Discover Features" })).toBeInTheDocument();
  });

  it("starts the path it was given with the Planning selection, and shows the proposal for review", async () => {
    const user = userEvent.setup();
    const fetchMock = stubEndpoints({ terminal: review });

    render(<MapGenerationPanel trigger="bootstrap" hasMap={false} />);
    await user.click(screen.getByRole("button", { name: "Generate the Feature map" }));

    expect(bodyOf(fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!)).toMatchObject({
      trigger: "bootstrap",
      model: "gpt-5.6-sol",
      effort: "medium",
    });
    // The run settles on the first poll, a second after the start.
    expect(
      await screen.findByRole("heading", { name: "Review the proposal" }, { timeout: 4000 }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Feature search")).toBeChecked();
    expect(screen.getAllByText("src/search.ts#searchWiki")).toHaveLength(2);
    // What was not proposed is said, with the reason.
    expect(screen.getByText("Feature ghost")).toBeInTheDocument();
    expect(screen.getByText(/1 Agent call \(1,200 tokens, estimated\)/)).toBeInTheDocument();
  });

  it("finds a proposal that was waiting when the page opened", async () => {
    stubEndpoints({ existing: review });
    render(<MapGenerationPanel trigger="bootstrap" hasMap={false} />);
    expect(await screen.findByRole("heading", { name: "Review the proposal" })).toBeInTheDocument();
  });

  it("approves without the Features the reviewer unticked, and refreshes the page", async () => {
    const user = userEvent.setup();
    const fetchMock = stubEndpoints({
      existing: review,
      decision: { status: 200, body: { revision: "sha256:abc", changed: true, features: 1, added: 1, captured: 1 } },
    });

    render(<MapGenerationPanel trigger="bootstrap" hasMap={false} />);
    await user.click(await screen.findByLabelText("Feature search"));
    await user.click(screen.getByRole("button", { name: "Approve and write the Feature map" }));

    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    const decision = fetchMock.mock.calls.find(([input]) => String(input).endsWith("/decision"))!;
    expect(bodyOf(decision)).toEqual({
      decision: "approve",
      runId: "feature-map-generation-1",
      excluded: ["search"],
    });
    expect(screen.getByRole("status")).toHaveTextContent("The Feature map was written: 1 Feature added, 1 in all");
    expect(screen.queryByRole("heading", { name: "Review the proposal" })).not.toBeInTheDocument();
  });

  it("keeps the proposal on screen when the write is refused, and says why", async () => {
    const user = userEvent.setup();
    stubEndpoints({
      existing: review,
      decision: { status: 409, body: { error: "The Feature map changed since this change was built." } },
    });

    render(<MapGenerationPanel trigger="bootstrap" hasMap={false} />);
    await user.click(await screen.findByRole("button", { name: "Approve and write the Feature map" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("The Feature map changed since this change was built.");
    expect(screen.getByRole("heading", { name: "Review the proposal" })).toBeInTheDocument();
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("discards a proposal and returns to the action", async () => {
    const user = userEvent.setup();
    const fetchMock = stubEndpoints({ existing: review, decision: { status: 200, body: { discarded: true } } });

    render(<MapGenerationPanel trigger="bootstrap" hasMap={false} />);
    await user.click(await screen.findByRole("button", { name: "Discard the proposal" }));

    expect(await screen.findByRole("button", { name: "Generate the Feature map" })).toBeEnabled();
    const decision = fetchMock.mock.calls.find(([input]) => String(input).endsWith("/decision"))!;
    expect(bodyOf(decision)).toEqual({ decision: "discard", runId: "feature-map-generation-1" });
  });

  it("names the step a failed run stopped in and offers to start again", async () => {
    const user = userEvent.setup();
    stubEndpoints({
      terminal: snapshot({
        phase: "error",
        step: "proposing",
        failedStep: "proposing",
        error: "Feature map proposal agent exited with code 1.",
      }),
    });

    render(<MapGenerationPanel trigger="bootstrap" hasMap={false} />);
    await user.click(screen.getByRole("button", { name: "Generate the Feature map" }));

    const alert = await screen.findByRole("alert", undefined, { timeout: 4000 });
    expect(alert).toHaveTextContent("failed while the agent is reading the source and proposing features");
    expect(alert).toHaveTextContent("The Feature map is not changed.");
    expect(screen.getByRole("button", { name: "Start again" })).toBeEnabled();
  });
});
