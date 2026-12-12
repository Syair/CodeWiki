import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MapRunSnapshot } from "@/lib/wiki/map-generation/map-run";
import { diffFeatureMap, type MapDiff } from "@/lib/wiki/map-integrator/diff";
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
    handsOverTo: [],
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

const reviewDraft = {
  appScope: "A small app.",
  checkedScope: ["README.md"],
  unknowns: ["Whether there is a CLI."],
  featureDomains: [],
  features: [feature("search"), feature("sign-in")],
  removedFeatures: [],
  removedFeatureDomains: [],
};

const review = snapshot({
  phase: "complete",
  step: "review",
  proposal: {
    draft: reviewDraft,
    diff: diffFeatureMap(null, reviewDraft),
    addedFeatures: ["search", "sign-in"],
    judgments: [],
    corrections: [],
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

  it("requires a reason to close an Unknown and submits it with this approval", async () => {
    const user = userEvent.setup();
    const fetchMock = stubEndpoints({ existing: review, decision: {
      status: 200, body: { revision: "sha256:abc", changed: true, features: 2, added: 2, captured: 2 },
    } });
    render(<MapGenerationPanel trigger="bootstrap" hasMap={false} />);
    await user.click(await screen.findByText("Review open questions (1)"));
    await user.selectOptions(screen.getByRole("combobox", { name: /Whether there is a CLI/ }), "resolve");
    const approve = screen.getByRole("button", { name: "Approve and write the Feature map" });
    expect(approve).toBeDisabled();
    await user.type(screen.getByRole("textbox", { name: /Reason/ }), "Confirmed in the CLI manual.");
    await user.click(approve);
    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    const decision = fetchMock.mock.calls.find(([input]) => String(input).endsWith("/decision"))!;
    expect(bodyOf(decision)).toMatchObject({ unknownReviews: [{
      question: reviewDraft.unknowns[0], action: "resolve", reason: "Confirmed in the CLI manual.",
    }] });
  });

  it("asks for explicit review of near matches unless one proposal is excluded", async () => {
    const user = userEvent.setup();
    const fetchMock = stubEndpoints({ existing: { ...review, proposal: { ...review.proposal!, similar: [
      { item: "new:sign-in", other: "new:search", message: "Shared goal and evidence. Check these two Features." },
    ] } } });
    render(<MapGenerationPanel trigger="bootstrap" hasMap={false} />);
    expect(await screen.findByText(/Shared goal and evidence/)).toBeVisible();
    const approve = screen.getByRole("button", { name: "Approve and write the Feature map" });
    expect(approve).toBeDisabled();
    await user.click(screen.getByLabelText(/reviewed the similar Features/i));
    expect(approve).toBeEnabled();
    await user.click(screen.getByLabelText("Feature search"));
    expect(screen.queryByText(/Shared goal and evidence/)).toBeNull();
    expect(approve).toBeEnabled();
    await user.click(screen.getByLabelText("Feature search"));
    expect(approve).toBeDisabled();
    await user.click(screen.getByLabelText(/reviewed the similar Features/i));
    await user.click(approve);
    const decision = fetchMock.mock.calls.find(([input]) => String(input).endsWith("/decision"))!;
    expect(bodyOf(decision)).toMatchObject({ reviewedSimilar: true, excluded: [] });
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
      // The map revision the review was shown against.
      revision: "none",
      excluded: ["new:search"],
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

  it("shows a proposal on an existing map as what it adds, changes and removes", async () => {
    const user = userEvent.setup();
    const diff: MapDiff = {
      features: [
        { ...diffFeatureMap(null, reviewDraft).features[0] },
        {
          kind: "changed",
          item: "feature:01JD0000000000000000000001",
          featureId: "01JD0000000000000000000001",
          name: "Sign in",
          fields: [{ field: "State chart", before: "undetermined. Not examined.", after: "applicable. It has steps." }],
          evidence: { added: ["src/auth.ts#logout"], removed: [] },
          reverified: false,
          links: { added: ["State chart to write: Signing in"], removed: [] },
        },
        {
          kind: "removed",
          item: "feature:01JD0000000000000000000002",
          featureId: "01JD0000000000000000000002",
          name: "Old search",
          how: "split",
          successors: ["Feature search", "Feature browse"],
        },
      ],
      featureDomains: [{ kind: "added", name: "Finding things", parent: null }],
      appScope: null,
      checkedScope: { added: ["README.md"], removed: [] },
      unknowns: { added: [], removed: [] },
    };
    const fetchMock = stubEndpoints({
      existing: snapshot({
        phase: "complete",
        step: "review",
        baseRevision: "sha256:seen",
        proposal: {
          ...review.proposal!,
          diff,
          corrections: [
            { featureId: "01JD0000000000000000000001", name: "Sign in", reason: "The form no longer asks for a code." },
          ],
        },
      }),
      decision: { status: 200, body: { revision: "sha256:next", changed: true, features: 2, added: 1, captured: 1 } },
    });

    render(<MapGenerationPanel trigger="discovery" hasMap />);

    expect(await screen.findByRole("heading", { name: "1 Feature added" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "1 Feature changed" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "1 Feature removed" })).toBeInTheDocument();
    // A change says the field, what it was and what it becomes.
    expect(screen.getByText("undetermined. Not examined.")).toBeInTheDocument();
    expect(screen.getByText("applicable. It has steps.")).toBeInTheDocument();
    expect(screen.getByText("src/auth.ts#logout")).toBeInTheDocument();
    // Replaced text carries the reason the proposal gave for it.
    expect(screen.getByText("Corrected because: The form no longer asks for a code.")).toBeInTheDocument();
    // A split is a removal with what takes its place, never a rename.
    expect(screen.getByText("Removed: split")).toBeInTheDocument();
    expect(screen.getByText(/In its place: Feature search, Feature browse\./)).toBeInTheDocument();
    expect(screen.getByText("Finding things")).toBeInTheDocument();

    // The reviewer keeps the Feature that was to be removed, and approves the rest.
    await user.click(screen.getByLabelText("Old search"));
    await user.click(screen.getByRole("button", { name: "Approve and write the Feature map" }));

    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    const decision = fetchMock.mock.calls.find(([input]) => String(input).endsWith("/decision"))!;
    expect(bodyOf(decision)).toEqual({
      decision: "approve",
      runId: "feature-map-generation-1",
      revision: "sha256:seen",
      excluded: ["feature:01JD0000000000000000000002"],
    });
  });

  it("offers nothing to write once every item is unticked", async () => {
    const user = userEvent.setup();
    stubEndpoints({ existing: review });

    render(<MapGenerationPanel trigger="bootstrap" hasMap={false} />);
    await user.click(await screen.findByLabelText("Feature search"));
    await user.click(screen.getByLabelText("Feature sign-in"));

    expect(screen.getByRole("button", { name: "Nothing to write" })).toBeDisabled();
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
