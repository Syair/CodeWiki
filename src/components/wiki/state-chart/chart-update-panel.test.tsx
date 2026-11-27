import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ChartEnhancementSnapshot } from "@/lib/wiki/map-generation/chart-enhancement";
import { ChartUpdatePanel } from "./chart-update-panel";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock("next/navigation", () => ({ usePathname: () => "/wiki", useRouter: () => router }));
vi.mock("@/components/wiki/use-agents", async () => {
  const { stubAgentChoice } = await import("@/test/agent-choice");
  return {
    useAgents: () => stubAgentChoice({ selection: { model: "gpt-5.6-sol", effort: "medium" } }),
  };
});

const NOW = "2026-11-27T00:00:00.000Z";
const PAGE = "01JD00000000000000000000P1";
const CHART = "sign-in";
const BEFORE = '# Sign-in\n\n<StateChart\n  model={{ effect: "An error appears" }}\n/>\n';
const AFTER = '# Sign-in\n\n<StateChart\n  model={{ effect: "An error and a retry link appear" }}\n/>\n';

const review = {
  id: "state-chart-enhancement-7",
  projectPath: "C:/repo",
  phase: "complete",
  agent: { id: "codex", model: "gpt-5.6-sol", effort: "medium" },
  startedAt: NOW,
  updatedAt: NOW,
  lastActivityAt: NOW,
  heartbeatAt: NOW,
  target: { kind: "update", pageId: PAGE, chartId: CHART },
  step: "review",
  usage: { calls: 1, promptTokens: 900, outputTokens: 300 },
  proposal: {
    slug: "sign-in",
    title: "Sign-in",
    before: BEFORE,
    after: AFTER,
    chart: {
      chartId: CHART,
      fields: [],
      states: [{ id: "locked", change: "added" }],
      transitions: [{ id: "reject", change: "changed", fields: ["effect"] }],
    },
    pageRevision: "rev-seen",
  },
  expectation: { projectId: null, mapRevision: "sha256:map" },
} as unknown as ChartEnhancementSnapshot;

function stubEndpoints() {
  let held: ChartEnhancementSnapshot | null = null;
  const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/decision")) {
      return Response.json({
        page: { id: PAGE, slug: "sign-in", title: "Sign-in", url: "/wiki/sign-in" },
        binding: { state: "bound" },
      });
    }
    if ((init?.method ?? "GET") === "POST") {
      held = review;
      return Response.json({ ...review, phase: "running", proposal: null }, { status: 202 });
    }
    return Response.json({ run: held });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const bodies = (fetchMock: ReturnType<typeof stubEndpoints>) =>
  fetchMock.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => JSON.parse(String(init?.body)));

afterEach(() => {
  vi.unstubAllGlobals();
  router.refresh.mockReset();
});

describe("ChartUpdatePanel", () => {
  it("updates the chart through its owner Page: the review names the change by id, and approval names the revision", async () => {
    const fetchMock = stubEndpoints();
    const user = userEvent.setup();
    render(<ChartUpdatePanel pageId={PAGE} chartId={CHART} ownerTitle="Sign-in" />);

    await user.click(screen.getByRole("button", { name: "Update this chart" }));
    await user.click(screen.getByRole("button", { name: "Update the chart" }));

    const changes = await screen.findByRole("list", { name: "Changes to the State chart" }, { timeout: 4000 });
    expect(within(changes).getByText(/States:/).parentElement).toHaveTextContent("Added locked");
    expect(within(changes).getByText(/Transitions:/).parentElement).toHaveTextContent("Changed reject (effect)");
    expect(screen.getByText(/is updated on this/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Approve and update the Page" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Every Feature that links the chart still does.");

    const [start, decision] = bodies(fetchMock);
    expect(start).toMatchObject({ pageId: PAGE, chartId: CHART });
    expect(start).not.toHaveProperty("featureId");
    expect(decision).toEqual({ decision: "approve", runId: review.id, revision: "rev-seen" });
    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
  });
});
