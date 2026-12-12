import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import type { WorkspaceMapRunSnapshot, WorkspaceMemberRun } from "@/lib/wiki/map-generation/workspace-run";

vi.mock("next/navigation", () => ({ usePathname: () => "/w/ws", useRouter: () => ({ refresh: vi.fn() }) }));

import { WorkspaceGenerationSummary } from "./workspace-generation-summary";

const NOW = "2026-12-10T00:00:00.000Z";

function memberRun(name: string, status: WorkspaceMemberRun["status"]): WorkspaceMemberRun {
  return {
    identity: `/repo/${name}`,
    name,
    path: `/repo/${name}`,
    projectId: null,
    status,
    trigger: null,
    step: null,
    failedStep: null,
    runId: null,
    addedFeatures: null,
    skip: null,
    error: null,
    usage: { calls: 0, promptTokens: 0, outputTokens: 0 },
  };
}

function run(workspaceId: string, phase: WorkspaceMapRunSnapshot["phase"], members: WorkspaceMemberRun[]): WorkspaceMapRunSnapshot {
  return {
    id: "workspace-feature-map-generation-1",
    projectPath: `workspace:${workspaceId}`,
    phase,
    agent: { id: "codex", model: "gpt-5.6-sol", effort: "medium" },
    startedAt: NOW,
    updatedAt: NOW,
    lastActivityAt: NOW,
    heartbeatAt: NOW,
    workspaceId,
    workspaceName: "Shop",
    members,
    usage: { calls: 0, promptTokens: 0, outputTokens: 0 },
  };
}

function stub(held: WorkspaceMapRunSnapshot | null) {
  const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () =>
    Response.json({ run: held }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("WorkspaceGenerationSummary", () => {
  it("audit: Overview reports a batch failure when no member was started", async () => {
    stub({ ...run("ws", "error", [memberRun("web", "queued")]), error: "Evidence collection failed." });
    const { container } = render(<WorkspaceGenerationSummary workspaceId="ws" />);
    await waitFor(() => expect(container).not.toBeEmptyDOMElement());
    expect(container).toHaveTextContent(/failed|failure|error|could not/i);
    expect(container).not.toHaveTextContent(/waits its turn/i);
  });

  it("shows the recorded checkout notice even after the run ends", async () => {
    const checkoutNotice = "Claude Code tools may read other checkouts.";
    stub({ ...run("ws", "complete", [memberRun("api", "review")]), checkoutNotice });
    render(<WorkspaceGenerationSummary workspaceId="ws" />);
    expect(await screen.findByText(checkoutNotice)).toBeVisible();
  });

  it("counts the members of the last run from its own snapshot, and sends the reader to Projects", async () => {
    const fetchMock = stub(
      run("ws", "complete", [memberRun("web", "review"), memberRun("api", "review"), memberRun("docs", "skipped")]),
    );
    render(<WorkspaceGenerationSummary workspaceId="ws" />);

    expect(await screen.findByRole("status")).toHaveTextContent("The last Feature map generation has finished.");
    expect(screen.getByText("2 proposals wait for review in their projects")).toBeInTheDocument();
    expect(screen.getByText("1 member was not generated")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Follow it in Projects" })).toHaveAttribute("href", "/w/ws/projects");
    // It reads the run and starts nothing.
    expect(fetchMock.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
  });

  it("draws nothing when there is no run, or the run held is another Workspace's", async () => {
    const fetchMock = stub(null);
    const { container, unmount } = render(<WorkspaceGenerationSummary workspaceId="ws" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
    unmount();

    stub(run("other", "running", [memberRun("web", "running")]));
    const other = render(<WorkspaceGenerationSummary workspaceId="ws" />);
    await waitFor(() => expect(other.container).toBeEmptyDOMElement());
  });
});
