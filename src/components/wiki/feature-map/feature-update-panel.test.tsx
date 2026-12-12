import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { FeatureUpdateSnapshot } from "@/lib/wiki/map-generation/feature-update";
import { FeatureUpdatePanel } from "./feature-update-panel";
import { OPEN_ADD_REFERENCE_EVENT } from "./structural-repair-panel";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock("next/navigation", () => ({ usePathname: () => "/wiki", useRouter: () => router }));
vi.mock("@/components/wiki/use-agents", async () => {
  const { stubAgentChoice } = await import("@/test/agent-choice");
  return {
    useAgents: () => stubAgentChoice({ selection: { model: "gpt-5.6-sol", effort: "medium" } }),
  };
});

const NOW = "2026-11-26T00:00:00.000Z";
const FEATURE = "01JD0000000000000000000001";

function snapshot(overrides: Partial<FeatureUpdateSnapshot> = {}): FeatureUpdateSnapshot {
  return {
    id: "feature-update-1",
    projectPath: "C:/repo",
    phase: "running",
    agent: { id: "codex", model: "gpt-5.6-sol", effort: "medium" },
    startedAt: NOW,
    updatedAt: NOW,
    lastActivityAt: NOW,
    heartbeatAt: NOW,
    featureId: FEATURE,
    name: "Sign in",
    step: "proposing",
    usage: { calls: 1, promptTokens: 4200, outputTokens: 120 },
    stale: [{ reference: "src/auth.ts#login", reason: "Changed since it was captured at commit 0123456789ab." }],
    baseRevision: "sha256:map-seen",
    proposal: null,
    ...overrides,
  } as FeatureUpdateSnapshot;
}

const corrected = snapshot({
  phase: "complete",
  step: "review",
  proposal: {
    outcome: "corrected",
    reason: "Signing in now needs a second factor.",
    draft: {} as never,
    change: {
      kind: "changed",
      item: "feature:x",
      featureId: FEATURE,
      name: "Sign in",
      fields: [{ field: "User goal", before: "Get into the app.", after: "Get into the app with a second factor." }],
      evidence: { added: [], removed: [] },
      reverified: true,
      links: { added: [], removed: [] },
    },
  },
});

const structural = snapshot({
  phase: "complete",
  step: "review",
  proposal: { outcome: "structural", reason: "login no longer signs anyone in.", draft: null, change: null },
});

function stubEndpoints(options: { existing?: FeatureUpdateSnapshot | null; terminal?: FeatureUpdateSnapshot }) {
  let held = options.existing ?? null;
  const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith("/decision")) return Response.json({ revision: "sha256:after", discarded: true });
    if (method === "POST") {
      held = options.terminal ?? snapshot();
      return Response.json(snapshot(), { status: 202 });
    }
    return Response.json({ run: held });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const bodyOf = (call: [RequestInfo | URL, RequestInit?]) => JSON.parse(String(call[1]?.body));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  router.refresh.mockReset();
});

describe("FeatureUpdatePanel", () => {
  it("starts an update for this Feature with the chosen Agent", async () => {
    const user = userEvent.setup();
    const fetchMock = stubEndpoints({ terminal: corrected });
    render(<FeatureUpdatePanel featureId={FEATURE} />);

    await user.click(screen.getByRole("button", { name: "Update this Feature" }));
    await user.click(screen.getByRole("button", { name: "Check against the code" }));

    expect(bodyOf(fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!)).toMatchObject({
      featureId: FEATURE,
      model: "gpt-5.6-sol",
    });
    expect(await screen.findByRole("heading", { name: "Review the update" }, { timeout: 4000 })).toBeInTheDocument();
  });

  it("shows the new text against the old, why the run ran and what it cost", async () => {
    stubEndpoints({ existing: corrected });
    render(<FeatureUpdatePanel featureId={FEATURE} />);

    expect(await screen.findByRole("heading", { name: "Review the update" })).toBeInTheDocument();
    expect(screen.getByText("Get into the app.")).toBeInTheDocument();
    expect(screen.getByText("Get into the app with a second factor.")).toBeInTheDocument();
    expect(screen.getByText("Signing in now needs a second factor.")).toBeInTheDocument();
    expect(screen.getByText("src/auth.ts#login")).toBeInTheDocument();
    expect(screen.getByText(/1 Agent call, 4,200 tokens in, 120 out/)).toBeInTheDocument();
  });

  it("calls the cost an estimate unless the Agent reported every call's usage", async () => {
    stubEndpoints({ existing: corrected });
    const { unmount } = render(<FeatureUpdatePanel featureId={FEATURE} />);
    expect(await screen.findByText(/4,200 tokens in, 120 out \(estimated\)\./)).toBeInTheDocument();
    unmount();

    stubEndpoints({ existing: { ...corrected, usage: { ...corrected.usage, measuredCalls: 1 } } });
    render(<FeatureUpdatePanel featureId={FEATURE} />);
    expect(await screen.findByText(/4,200 tokens in, 120 out\./)).toBeInTheDocument();
  });

  it("approves naming the map revision the review was shown against, and refreshes the map", async () => {
    const user = userEvent.setup();
    const fetchMock = stubEndpoints({ existing: corrected });
    render(<FeatureUpdatePanel featureId={FEATURE} />);

    await user.click(await screen.findByRole("button", { name: "Approve the new text" }));

    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    const decision = fetchMock.mock.calls.find(([input]) => String(input).endsWith("/decision"))!;
    expect(bodyOf(decision)).toEqual({ decision: "approve", runId: "feature-update-1", revision: "sha256:map-seen" });
    expect(screen.getByText(/The Feature was updated and its evidence captured again/)).toBeInTheDocument();
  });

  it("offers nothing to approve for a structural change, and says a structural repair is needed", async () => {
    stubEndpoints({ existing: structural });
    render(<FeatureUpdatePanel featureId={FEATURE} />);

    expect(await screen.findByText(/needs a structural repair/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Approve/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
  });

  it("hands a structural change over to Add a Reference for this Feature", async () => {
    stubEndpoints({ existing: structural });
    const user = userEvent.setup();
    const opened: unknown[] = [];
    const listen = (event: Event) => opened.push((event as CustomEvent).detail);
    window.addEventListener(OPEN_ADD_REFERENCE_EVENT, listen);
    try {
      render(<FeatureUpdatePanel featureId={FEATURE} />);
      await user.click(await screen.findByRole("button", { name: "Add a Reference" }));
      expect(opened).toEqual([FEATURE]);
    } finally {
      window.removeEventListener(OPEN_ADD_REFERENCE_EVENT, listen);
    }
  });

  it("audit: polling Feature A cannot offer approval for the next run on Feature B", async () => {
    const b = snapshot({
      ...corrected, id: "feature-update-2", featureId: "01JD0000000000000000000002", name: "Plan",
      proposal: { outcome: "still-true", reason: "Only B was checked.", draft: {} as never, change: null },
    });
    let gets = 0;
    const calls = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return Response.json({ revision: "sha256:after" });
      return Response.json({ run: ++gets === 1 ? snapshot() : b });
    });
    vi.stubGlobal("fetch", calls);
    render(<FeatureUpdatePanel featureId={FEATURE} />);
    await screen.findByRole("button", { name: "Cancel" });
    await waitFor(() => expect(gets).toBeGreaterThanOrEqual(2), { timeout: 4000 });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull());
    const approve = screen.queryByRole("button", { name: "Approve and capture again" });
    if (approve) await userEvent.setup().click(approve);
    const decisions = calls.mock.calls.filter(([, init]) => init?.method === "POST").map(bodyOf);
    expect(decisions).toEqual([]);
    expect(screen.queryByText(/Only B was checked/)).not.toBeInTheDocument();
  });

  it("does not adopt a run that belongs to another Feature", async () => {
    stubEndpoints({ existing: snapshot({ ...corrected, featureId: "01JD0000000000000000000002" }) });
    render(<FeatureUpdatePanel featureId={FEATURE} />);

    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Update this Feature" })).toBeInTheDocument();
  });
});
