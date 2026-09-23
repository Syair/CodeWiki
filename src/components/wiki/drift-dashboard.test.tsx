import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import type { RefreshRunSnapshot } from "@/lib/wiki/refresh-run";
import { driftDashboardPages } from "@/lib/wiki/drift-payload";
import { DEFAULT_FRESHNESS_THRESHOLDS } from "@/lib/wiki/policy";
import { DriftDashboard } from "./drift-dashboard";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));
const refreshApi = vi.hoisted(() => ({
  read: vi.fn(),
  start: vi.fn(),
  cancel: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("./agent-model-control", () => ({
  AgentModelBadge: ({ prefix }: { prefix: string }) => <span>{prefix} model</span>,
}));
vi.mock("./use-agents", () => ({
  useAgents: () => ({
    agents: [{ id: "codex", available: true }],
    agentId: "codex",
    model: "gpt-5.6-sol",
    effort: "medium",
  }),
}));
vi.mock("./graph-health", () => ({ GraphHealthSection: () => null }));
vi.mock("./malformed-section", () => ({ MalformedSection: () => null }));
vi.mock("@/lib/wiki/page-refresh-client", () => ({
  pageBatchRefreshClient: {
    read: refreshApi.read,
    start: refreshApi.start,
    cancel: refreshApi.cancel,
  },
}));

function activeRun(): RefreshRunSnapshot {
  const now = new Date().toISOString();
  return {
    id: "refresh-1",
    projectPath: "/repo",
    phase: "running",
    pages: [
      { slug: "alpha", status: "running" },
      { slug: "beta", status: "queued" },
    ],
    agent: { id: "codex", model: "gpt-5.6-sol", effort: "medium" },
    startedAt: now,
    updatedAt: now,
    lastActivityAt: now,
    heartbeatAt: now,
  };
}

const pages = driftDashboardPages(
  [
    {
      id: "page-alpha",
      slug: "alpha",
      title: "Alpha",
      type: "area",
      generated_at_sha: "abc123",
      verified_at_sha: null,
      state: "stale" as const,
      refs: [],
    },
    {
      id: "page-beta",
      slug: "beta",
      title: "Beta",
      type: "area",
      generated_at_sha: "abc123",
      verified_at_sha: null,
      state: "stale" as const,
      refs: [],
    },
  ],
  {
    lag: new Map([
      ["alpha", { kind: "known", commits: 4, spanMs: 86_400_000, anchoredAt: 1 }],
      ["beta", { kind: "known", commits: 1, spanMs: 86_400_000, anchoredAt: 1 }],
    ]),
    thresholds: DEFAULT_FRESHNESS_THRESHOLDS,
  },
);

beforeEach(() => {
  refreshApi.read.mockResolvedValue({ run: activeRun() });
  router.refresh.mockReset();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("DriftDashboard refresh progress", () => {
  it("restores the active server run after the dashboard remounts", async () => {
    const props = {
      pages,
      graph: { dangling: [], orphans: [] },
      malformed: [],
      headSha: "abc123",
    };
    const first = render(<DriftDashboard {...props} />);

    const firstProgress = await screen.findByRole("region", {
      name: "Page refresh progress",
    });
    expect(within(firstProgress).getByText(/0 of 2 Pages finished/)).toBeVisible();
    expect(within(firstProgress).getByText(/1 running/)).toBeVisible();
    expect(within(firstProgress).getByText(/1 queued/)).toBeVisible();
    expect(within(firstProgress).getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "0",
    );

    first.unmount();
    render(<DriftDashboard {...props} />);

    await waitFor(() => expect(refreshApi.read).toHaveBeenCalledTimes(2));
    expect(
      await screen.findByRole("region", { name: "Page refresh progress" }),
    ).toBeVisible();
    expect(screen.getByText("refreshing…")).toBeVisible();
    expect(screen.getByText("queued")).toBeVisible();
  });
});
