import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import type { RefreshRunSnapshot } from "@/lib/wiki/refresh-run";
import { driftDashboardPages } from "@/lib/wiki/drift-payload";
import { summarizeWikiFreshness, type TrunkBasisReading } from "@/lib/wiki/freshness-summary";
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

/** A full clone on its trunk: every evidence value placed, none newer. */
const PLACED = { trunk: "main", newer: [], shallow: [], incomplete: false };

const staleRef = {
  ref: { kind: "file" as const, path: "src/a.ts" },
  status: "stale" as const,
  reason: "changed",
};

const pages = driftDashboardPages(
  [
    {
      id: "page-alpha",
      slug: "alpha",
      title: "Alpha",
      type: "area",
      role: "content" as const,
      generated_at_sha: "abc123",
      verified_at_sha: null,
      state: "stale" as const,
      refs: [staleRef],
      placement: PLACED,
    },
    {
      id: "page-beta",
      slug: "beta",
      title: "Beta",
      type: "area",
      role: "content" as const,
      generated_at_sha: "abc123",
      verified_at_sha: null,
      state: "stale" as const,
      refs: [staleRef],
      placement: PLACED,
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

const trunk: TrunkBasisReading = {
  trunk: "main",
  ref: "main",
  label: `main@${"786f4bb".padEnd(12, "0")}`,
  tip: "786f4bb".padEnd(40, "0"),
  tipAt: Date.UTC(2026, 8, 20),
  measuredAt: Date.UTC(2026, 8, 21),
  unpushed: null,
  local: { tip: "786f4bb".padEnd(40, "0") },
  tracking: null,
  facts: [],
};
const summary = summarizeWikiFreshness(pages, { tipAt: trunk.tipAt });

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
      summary,
      trunk,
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

  it("shows a needs-clean-source refusal on its row, in the refusal's own words", async () => {
    const message =
      "src/a.ts has uncommitted changes under a stale citation, so a refresh would " +
      "describe code the anchor commit does not contain (ADR-0039).";
    refreshApi.read.mockResolvedValue({
      run: {
        ...activeRun(),
        phase: "complete",
        pages: [
          {
            slug: "alpha",
            status: "done",
            result: { status: "needs-clean-source", slug: "alpha", paths: ["src/a.ts"], message },
          },
          { slug: "beta", status: "done", result: { status: "busy" } },
        ],
      } satisfies RefreshRunSnapshot,
    });
    render(
      <DriftDashboard
        pages={pages}
        graph={{ dangling: [], orphans: [] }}
        malformed={[]}
        headSha="abc123"
        summary={summary}
        trunk={trunk}
      />,
    );

    const row = (await screen.findByText(message)).closest("li");
    expect(row).not.toBeNull();
    expect(within(row!).getByRole("link", { name: "Alpha" })).toBeVisible();
    expect(screen.queryByText(/was not found/)).toBeNull();
    expect(screen.getByText("Another wiki write is in progress. Try again shortly.")).toBeVisible();
  });
});

/**
 * Drift reads the working tree at HEAD; Lag counts the local trunk up to its
 * tip (ADR-0040). The header must never claim Lag was measured at HEAD when
 * those are different commits, as they are on any feature branch.
 */
describe("DriftDashboard measured-at header", () => {
  const base = {
    pages,
    graph: { dangling: [], orphans: [] },
    malformed: [],
    summary,
  };

  it("names HEAD and the trunk tip apart when they differ", async () => {
    render(<DriftDashboard {...base} headSha="784ade4" trunk={trunk} />);

    expect(
      screen.getByText("wiki-wide freshness · drift at HEAD 784ade4 · Lag at main@786f4bb"),
    ).toBeVisible();
    await waitFor(() => expect(refreshApi.read).toHaveBeenCalled());
  });

  it("names the tip by the basis ref that held it", async () => {
    // A tracking basis: origin/main's tip, which a stale local main never held.
    const tip = "abc1234".padEnd(40, "0");
    const tracking = { ...trunk, ref: "origin/main", label: `origin/main@${tip.slice(0, 12)}`, tip };
    render(<DriftDashboard {...base} headSha="784ade4" trunk={tracking} />);

    expect(
      screen.getByText("wiki-wide freshness · drift at HEAD 784ade4 · Lag at origin/main@abc1234"),
    ).toBeVisible();
    const strip = screen.getByRole("region", { name: "Wiki freshness summary" });
    expect(within(strip).getByText("origin/main@abc1234")).toBeVisible();
    await waitFor(() => expect(refreshApi.read).toHaveBeenCalled());
  });

  it("names one commit when HEAD is the trunk tip", async () => {
    render(<DriftDashboard {...base} headSha="786f4bb" trunk={trunk} />);

    expect(screen.getByText("wiki-wide freshness at main@786f4bb (HEAD)")).toBeVisible();
    await waitFor(() => expect(refreshApi.read).toHaveBeenCalled());
  });

  it("falls back to HEAD alone when there is no trunk history", async () => {
    render(<DriftDashboard {...base} headSha="784ade4" trunk={null} />);

    expect(screen.getByText("wiki-wide freshness at HEAD 784ade4")).toBeVisible();
    expect(
      within(screen.getByRole("region", { name: "Wiki freshness summary" })).getByText(
        /No Trunk history/,
      ),
    ).toBeVisible();
    await waitFor(() => expect(refreshApi.read).toHaveBeenCalled());
  });

  it("abbreviates the trunk tip the same way in the header and the strip", async () => {
    // `git rev-parse --short` grows past 7 characters in a larger repository.
    render(<DriftDashboard {...base} headSha="784ade4f0" trunk={trunk} />);

    expect(
      screen.getByText("wiki-wide freshness · drift at HEAD 784ade4f0 · Lag at main@786f4bb00"),
    ).toBeVisible();
    const strip = screen.getByRole("region", { name: "Wiki freshness summary" });
    expect(within(strip).getByText("main@786f4bb00")).toBeVisible();
    await waitFor(() => expect(refreshApi.read).toHaveBeenCalled());
  });

  it("renders the summary strip above the drift chips", async () => {
    render(<DriftDashboard {...base} headSha="784ade4" trunk={trunk} />);

    const strip = screen.getByRole("region", { name: "Wiki freshness summary" });
    expect(within(strip).getByText("2 of 2")).toBeVisible();
    const chip = screen.getByText("2 stale", { selector: "span.rounded-full" });
    expect(
      strip.compareDocumentPosition(chip) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await waitFor(() => expect(refreshApi.read).toHaveBeenCalled());
  });
});
