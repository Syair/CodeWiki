import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ChartEnhancementSnapshot } from "@/lib/wiki/map-generation/chart-enhancement";
import { ChartEnhancementPanel } from "./chart-enhancement-panel";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock("next/navigation", () => ({ usePathname: () => "/wiki", useRouter: () => router }));
vi.mock("@/components/wiki/use-agents", async () => {
  const { stubAgentChoice } = await import("@/test/agent-choice");
  return {
    useAgents: () => stubAgentChoice({ selection: { model: "gpt-5.6-sol", effort: "medium" } }),
  };
});

const NOW = "2026-11-18T00:00:00.000Z";
const FEATURE = "01JD0000000000000000000001";
const DESCRIPTION = "Signing in, from the form to a session.";
const PAGES = [
  { id: "01JD00000000000000000000P1", title: "Sign-in" },
  { id: "01JD00000000000000000000P2", title: "Sessions" },
];

const BEFORE = "# Sign-in\n\nWhat a visitor sees.\n\n## Signing in\n\nIt starts at the form.\n";
const AFTER = `${BEFORE}\nThe chart below shows it.\n\n<StateChart\n  model={{ id: "signing-in" }}\n/>\n`;

function snapshot(overrides: Partial<ChartEnhancementSnapshot> = {}): ChartEnhancementSnapshot {
  return {
    id: "state-chart-enhancement-1",
    projectPath: "C:/repo",
    phase: "running",
    agent: { id: "codex", model: "gpt-5.6-sol", effort: "medium" },
    startedAt: NOW,
    updatedAt: NOW,
    lastActivityAt: NOW,
    heartbeatAt: NOW,
    target: { kind: "add", pageId: PAGES[0].id, featureId: FEATURE, description: DESCRIPTION, chartId: "signing-in" },
    step: "writing",
    usage: { calls: 1, promptTokens: 900, outputTokens: 300 },
    proposal: null,
    expectation: { projectId: null, mapRevision: "sha256:map" },
    ...overrides,
  } as ChartEnhancementSnapshot;
}

const review = snapshot({
  phase: "complete",
  step: "review",
  proposal: {
    slug: "sign-in",
    title: "Sign-in",
    before: BEFORE,
    after: AFTER,
    chart: {
      chartId: "signing-in",
      fields: [],
      states: [{ id: "form", change: "added" }],
      transitions: [{ id: "submit", change: "added" }],
    },
    pageRevision: "rev-seen",
  },
});

function stubEndpoints(options: {
  existing?: ChartEnhancementSnapshot | null;
  terminal?: ChartEnhancementSnapshot;
  decision?: { status: number; body: unknown };
  bind?: { status: number; body: unknown };
}) {
  let held = options.existing ?? null;
  const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
    async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/bind")) {
        const bind = options.bind ?? { status: 200, body: { state: "bound" } };
        return Response.json(bind.body, { status: bind.status });
      }
      if (url.endsWith("/decision")) {
        const decision = options.decision ?? { status: 200, body: {} };
        return Response.json(decision.body, { status: decision.status });
      }
      if (method === "POST") {
        held = options.terminal ?? snapshot();
        return Response.json(snapshot(), { status: 202 });
      }
      return Response.json({ run: held });
    },
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const bodyOf = (call: [RequestInfo | URL, RequestInit?]) => JSON.parse(String(call[1]?.body));
const panel = (pages = PAGES) => (
  <ChartEnhancementPanel featureId={FEATURE} description={DESCRIPTION} pages={pages} />
);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  router.refresh.mockReset();
});

describe("ChartEnhancementPanel", () => {
  it("offers nothing to start when the Feature links no Page", () => {
    stubEndpoints({});
    render(panel([]));

    expect(screen.getByText(/No Page of this Feature can hold the chart yet/)).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("starts the enhancement for the Page the reviewer chose", async () => {
    const user = userEvent.setup();
    const fetchMock = stubEndpoints({ terminal: review });
    render(panel());

    await user.click(screen.getByRole("button", { name: "Add this chart to a Page" }));
    await user.selectOptions(screen.getByLabelText("Page"), "Sessions");
    await user.click(screen.getByRole("button", { name: "Write the State chart" }));

    expect(bodyOf(fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!)).toMatchObject({
      pageId: PAGES[1].id,
      featureId: FEATURE,
      description: DESCRIPTION,
      model: "gpt-5.6-sol",
    });
    expect(
      await screen.findByRole("heading", { name: "Review the change to “Sign-in”" }, { timeout: 4000 }),
    ).toBeInTheDocument();
  });

  it("shows the Page change as a diff: the lines added, with the unchanged ones cut to context", async () => {
    stubEndpoints({ existing: review });
    const { container } = render(panel());

    expect(await screen.findByRole("heading", { name: "Review the change to “Sign-in”" })).toBeInTheDocument();
    expect(screen.getByText(/6 lines added, 0 removed/)).toBeInTheDocument();
    const added = [...container.querySelectorAll('[data-diff-line="added"]')].map((line) => line.textContent);
    expect(added.join("\n")).toContain("<StateChart");
    expect(container.querySelectorAll('[data-diff-line="removed"]')).toHaveLength(0);
    // Seven lines of the Page are unchanged; three stay as context.
    expect(screen.getByText("4 unchanged lines")).toBeInTheDocument();
    // The diff can be reached and scrolled from the keyboard.
    expect(screen.getByRole("group", { name: "Changes to Sign-in" })).toHaveAttribute("tabindex", "0");
  });

  it("does not adopt a run that belongs to another pending chart", async () => {
    stubEndpoints({ existing: snapshot({ ...review, target: { ...review.target, kind: "add", description: "Another chart." } as never }) });
    render(panel());

    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Add this chart to a Page" })).toBeInTheDocument();
  });

  it("approves naming the Page revision the diff was shown against, and refreshes the Feature", async () => {
    const user = userEvent.setup();
    const fetchMock = stubEndpoints({
      existing: review,
      decision: {
        status: 200,
        body: { page: { id: PAGES[0].id, slug: "sign-in", title: "Sign-in", url: "/wiki/sign-in" }, binding: { state: "bound" } },
      },
    });
    render(panel());

    await user.click(await screen.findByRole("button", { name: "Approve and update the Page" }));

    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    const decision = fetchMock.mock.calls.find(([input]) => String(input).endsWith("/decision"))!;
    expect(bodyOf(decision)).toEqual({ decision: "approve", runId: "state-chart-enhancement-1", revision: "rev-seen" });
    expect(screen.getByRole("status")).toHaveTextContent("was updated and the State chart is linked to this Feature");
  });

  it("keeps the diff on screen when the approval is refused, and says why", async () => {
    const user = userEvent.setup();
    stubEndpoints({
      existing: review,
      decision: { status: 409, body: { error: "The Page changed since this State chart was proposed." } },
    });
    render(panel());

    await user.click(await screen.findByRole("button", { name: "Approve and update the Page" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("The Page changed since this State chart was proposed.");
    expect(screen.getByRole("heading", { name: "Review the change to “Sign-in”" })).toBeInTheDocument();
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("discards the change without writing, and returns to the action", async () => {
    const user = userEvent.setup();
    const fetchMock = stubEndpoints({ existing: review, decision: { status: 200, body: { discarded: true } } });
    render(panel());

    await user.click(await screen.findByRole("button", { name: "Discard the change" }));

    expect(await screen.findByRole("button", { name: "Add this chart to a Page" })).toBeInTheDocument();
    const decision = fetchMock.mock.calls.find(([input]) => String(input).endsWith("/decision"))!;
    expect(bodyOf(decision)).toEqual({ decision: "discard", runId: "state-chart-enhancement-1" });
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("says when the Page was updated and the chart was not linked, and retries the binding by itself", async () => {
    const user = userEvent.setup();
    const fetchMock = stubEndpoints({
      existing: review,
      decision: {
        status: 200,
        body: {
          page: { id: PAGES[0].id, slug: "sign-in", title: "Sign-in", url: "/wiki/sign-in" },
          binding: { state: "failed", message: "The Feature map changed since this run started.", retry: "binding-1" },
        },
      },
    });
    render(panel());

    await user.click(await screen.findByRole("button", { name: "Approve and update the Page" }));
    expect(await screen.findByText(/is not linked to this Feature yet/)).toHaveTextContent(
      "The Feature map changed since this run started.",
    );

    await user.click(screen.getByRole("button", { name: "Retry binding" }));

    expect(await screen.findByRole("status")).toHaveTextContent("the State chart is linked to this Feature");
    const bind = fetchMock.mock.calls.find(([input]) => String(input).endsWith("/bind"))!;
    expect(bodyOf(bind)).toEqual({ id: "binding-1" });
    // The retry starts no run: the only run request is the read on mount.
    expect(fetchMock.mock.calls.filter(([input, init]) => String(input).endsWith("/enhance") && init?.method === "POST")).toHaveLength(0);
  });
});
