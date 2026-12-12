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
let selected = "codex";
vi.mock("@/components/wiki/use-agents", async () => {
  const { stubAgentChoice } = await import("@/test/agent-choice");
  return { useAgents: () => stubAgentChoice({ selection: { agentId: selected } }) };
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
  selected = "codex";
  vi.unstubAllGlobals();
});

describe("WorkspaceMapGeneration", () => {
  it.each([["codex", "Codex"], ["claude", "Claude Code"]])("explains %s reads before a member is generated", async (id, name) => {
    selected = id;
    const fetchMock = stub(null);
    render(<WorkspaceMapGeneration workspaceId="ws" members={[status("web")]} />);
    const generate = screen.getByRole("button", { name: "Generate project Feature maps" });
    expect(generate).toHaveAccessibleDescription(new RegExp(name + ".*other checkouts.*outside"));
    expect(screen.getByText(/other checkouts/)).toBeVisible();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls.every(([, init]) => init?.method !== "POST")).toBe(true);
  });

  it("audit: Projects reports a batch failure when no member was started", async () => {
    stub({ ...run([memberRun("web", { status: "queued" })]), phase: "error", error: "Evidence collection failed." });
    const { container } = render(<WorkspaceMapGeneration workspaceId="ws" members={[status("web")]} />);
    await waitFor(() => expect(container).toHaveTextContent(/failed|failure|error|could not/i));
    expect(container).not.toHaveTextContent(/Done\.|Waiting its turn/i);
  });

  it("keeps a previous run's notice separate from the next API run", async () => {
    selected = "deepseek";
    const notice = "Codex tools may read other checkouts.";
    stub({ ...run([]), checkoutNotice: notice });
    render(<WorkspaceMapGeneration workspaceId="ws" members={[status("web")]} />);
    expect(await screen.findByText(notice)).toBeVisible();
    expect(screen.getByRole("button", { name: "Generate project Feature maps" })).not.toHaveAccessibleDescription();
  });

  it("picks every readable member, and starts one run over the picked ones", async () => {
    const fetchMock = stub(null);
    const user = userEvent.setup();
    const gone = status("gone", { kind: "not-registered", message: "No longer a registered project: /repo/gone" });
    render(<WorkspaceMapGeneration workspaceId="ws" members={[status("web"), gone, status("api")]} />);

    expect(screen.getByRole("checkbox", { name: "web" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "gone" })).not.toBeChecked();
    await user.click(screen.getByRole("checkbox", { name: "api" }));
    await user.click(screen.getByRole("button", { name: "Generate project Feature maps" }));

    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true));
    const [url, init] = fetchMock.mock.calls.find(([, i]) => i?.method === "POST")!;
    expect(String(url)).toBe("/api/workspaces/feature-map?id=ws");
    expect(JSON.parse(String(init!.body))).toMatchObject({ agentId: "codex", members: ["/repo/web"] });
  });

  it("keeps a completed proposal visible without a link when another checkout serves the id", async () => {
    stub({ ...run([
      memberRun("web", { status: "review", projectId: WEB_ID, checkout: "previous", addedFeatures: 2 }),
      memberRun("api", { status: "failed", error: "No evidence." }),
    ]) });
    render(<WorkspaceMapGeneration workspaceId="ws" members={[status("web"), status("api")]} />);
    expect(await screen.findByText(/2 Features proposed/)).toBeVisible();
    expect(screen.queryByRole("link", { name: /Review the proposal/ })).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent(/finished with failures/i);
  });

  it("sends the reviewer to each member's own Feature map, and a member with no Project id to its own wiki", async () => {
    stub(
      run([
        memberRun("web", { status: "review", projectId: WEB_ID, checkout: "own", addedFeatures: 2, usage: { calls: 1, promptTokens: 1, outputTokens: 1 } }),
        memberRun("api", {
          status: "skipped",
          skip: { kind: "no-project-id", message: "This wiki has no Project id." },
        }),
      ]),
    );
    const wikiUrl = `/p/${WEB_ID}/wiki/features?checkout=own`;
    render(<WorkspaceMapGeneration workspaceId="ws" members={[{ ...status("web"), wikiUrl }, status("api")]} />);

    const review = await screen.findByRole("link", { name: "Review the proposal in web" });
    expect(review).toHaveAttribute("href", wikiUrl);
    expect(screen.getByText(/2 Features proposed/)).toBeInTheDocument();
    expect(screen.getByText("This wiki has no Project id.")).toBeInTheDocument();
    // A Workspace writes nothing into a member's wiki (COD-301): the id is given there.
    expect(screen.queryByRole("button", { name: "Create Project id" })).not.toBeInTheDocument();
    expect(screen.getByText(/api needs a Project id/)).toBeInTheDocument();
  });

  it("tells a member with no Project id where to set it, and offers no action that switches the default project", async () => {
    const fetchMock = stub(
      run([memberRun("api", { status: "skipped", skip: { kind: "no-project-id", message: "This wiki has no Project id." } })]),
    );
    render(<WorkspaceMapGeneration workspaceId="ws" members={[status("api")]} />);

    const row = (await screen.findByText("This wiki has no Project id.")).closest("li")!;
    expect(row).toHaveTextContent(/api needs a Project id .* project switcher in the header/);
    // No control in the row, so nothing here can switch the default project.
    expect(row.querySelectorAll("button")).toHaveLength(0);
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("/api/projects"))).toBe(false);
  });
});
