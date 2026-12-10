import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  WorkspaceMapRunSnapshot,
  WorkspaceMemberRun,
} from "@/lib/wiki/map-generation/workspace-run";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import type { WorkspaceMemberStatus } from "@/lib/wiki/workspace/members";
import { WorkspaceMapGeneration } from "./workspace-map-generation";

vi.mock("next/navigation", () => ({ usePathname: () => "/wiki/workspace", useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/components/wiki/agent-model-control", () => ({
  AgentModelBadge: ({ prefix }: { prefix: string }) => <span>{prefix} model</span>,
}));
vi.mock("@/components/wiki/use-agents", async () => {
  const { stubAgentChoice } = await import("@/test/agent-choice");
  return { useAgents: () => stubAgentChoice({ selection: { agentId: "codex", model: "gpt-5.6-sol", effort: "medium" } }) };
});

const NOW = "2026-11-28T00:00:00.000Z";
const WEB_ID = `01M7E2E${"0".repeat(18)}A` as ProjectId;

function status(name: string, gap: WorkspaceMemberStatus["gap"] = null): WorkspaceMemberStatus {
  return {
    identity: `/repo/${name}`,
    name,
    path: `/repo/${name}`,
    gap,
    pages: gap ? null : 3,
    trunkBasis: null,
    basisFailure: null,
    head: null,
    offTrunk: null,
  };
}

function memberRun(name: string, overrides: Partial<WorkspaceMemberRun>): WorkspaceMemberRun {
  return {
    identity: `/repo/${name}`,
    name,
    path: `/repo/${name}`,
    projectId: null,
    status: "queued",
    trigger: null,
    step: null,
    failedStep: null,
    runId: null,
    addedFeatures: null,
    skip: null,
    error: null,
    usage: { calls: 0, promptTokens: 0, outputTokens: 0 },
    ...overrides,
  };
}

function run(members: WorkspaceMemberRun[]): WorkspaceMapRunSnapshot {
  return {
    id: "workspace-feature-map-generation-1",
    projectPath: "workspace:ws",
    phase: "complete",
    agent: { id: "codex", model: "gpt-5.6-sol", effort: "medium" },
    startedAt: NOW,
    updatedAt: NOW,
    lastActivityAt: NOW,
    heartbeatAt: NOW,
    workspaceId: "ws",
    workspaceName: "Shop",
    members,
    usage: { calls: 1, promptTokens: 10, outputTokens: 5 },
  };
}

function stub(held: WorkspaceMapRunSnapshot | null) {
  const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
    async (_input, init) =>
      init?.method === "POST" ? Response.json(held, { status: 202 }) : Response.json({ run: held }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("WorkspaceMapGeneration", () => {
  it("picks every readable member, and starts one run over the picked ones", async () => {
    const fetchMock = stub(null);
    const user = userEvent.setup();
    const gone = status("gone", { kind: "not-registered", message: "No longer a registered project: /repo/gone" });
    render(<WorkspaceMapGeneration workspaceId="ws" members={[status("web"), gone, status("api")]} />);

    expect(screen.getByRole("checkbox", { name: "web" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "gone" })).not.toBeChecked();
    await user.click(screen.getByRole("checkbox", { name: "api" }));
    await user.click(screen.getByRole("button", { name: "Generate Feature maps" }));

    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true));
    const [url, init] = fetchMock.mock.calls.find(([, i]) => i?.method === "POST")!;
    expect(String(url)).toBe("/api/workspaces/feature-map?id=ws");
    expect(JSON.parse(String(init!.body))).toMatchObject({ agentId: "codex", members: ["/repo/web"] });
  });

  it("sends the reviewer to each member's own Feature map, and a member with no Project id to its own wiki", async () => {
    stub(
      run([
        memberRun("web", { status: "review", projectId: WEB_ID, addedFeatures: 2, usage: { calls: 1, promptTokens: 1, outputTokens: 1 } }),
        memberRun("api", {
          status: "skipped",
          skip: { kind: "no-project-id", message: "This wiki has no Project id." },
        }),
      ]),
    );
    render(<WorkspaceMapGeneration workspaceId="ws" members={[status("web"), status("api")]} />);

    const review = await screen.findByRole("link", { name: "Review the proposal in web" });
    expect(review).toHaveAttribute("href", `/p/${WEB_ID}/wiki/features`);
    expect(screen.getByText(/2 Features proposed/)).toBeInTheDocument();
    expect(screen.getByText("This wiki has no Project id.")).toBeInTheDocument();
    // A Workspace writes nothing into a member's wiki (COD-301): the id is given there.
    expect(screen.queryByRole("button", { name: "Create Project id" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open api" })).toBeInTheDocument();
  });

  it("opens a member with no Project id as the default project, and writes nothing to its wiki", async () => {
    const fetchMock = stub(
      run([memberRun("api", { status: "skipped", skip: { kind: "no-project-id", message: "This wiki has no Project id." } })]),
    );
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    const user = userEvent.setup();
    render(<WorkspaceMapGeneration workspaceId="ws" members={[status("api")]} />);
    await user.click(await screen.findByRole("button", { name: "Open api" }));

    await waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
    const posts = fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(posts.map(([url, init]) => [String(url), JSON.parse(String(init!.body))])).toEqual([
      ["/api/projects/current", { path: "/repo/api" }],
    ]);
  });
});
