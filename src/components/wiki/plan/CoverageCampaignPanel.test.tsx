import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../use-agents";
import { CoverageCampaignPanel, type CoverageCampaignQueue, type CoverageCampaignView } from "./CoverageCampaignPanel";

const agent = {
  id: "codex",
  name: "Codex",
  transport: "cli",
  binary: null,
  available: true,
} as Agent;

const runningCampaign: CoverageCampaignView = {
  id: "campaign-1",
  status: "running",
  stopReason: null,
  agentId: "codex",
  model: null,
  effort: null,
  envelope: { agentCalls: 4, estimatedTokens: 10_000, elapsedMs: 1_800_000 },
  queueStock: 16,
  consumed: { agentCalls: 1, estimatedTokens: 500, elapsedMs: 60_000 },
  reserved: { agentCalls: 0, estimatedTokens: 0, elapsedMs: 0 },
  remaining: { agentCalls: 3, estimatedTokens: 9_500, elapsedMs: 1_740_000 },
  batchesRun: 2,
  staleRequeued: 2,
  createdAt: "2026-08-20T00:00:00.000Z",
  updatedAt: "2026-08-20T00:00:00.000Z",
  stoppedAt: null,
};

const readyItem = {
  id: "proposal-1",
  title: "Auth flow",
  type: "flow",
  status: "ready" as const,
  reviewHash: "a".repeat(64),
  purpose: "Auth purpose",
  topic: "Auth topic",
  candidateReferences: [{ kind: "file" as const, path: "src/a.ts" }],
  areaFiles: [],
  targetFiles: ["src/a.ts"],
  sourceSliceIds: ["area:a"],
  evidence: {
    sourceSliceIds: ["area:a"],
    targetFiles: ["src/a.ts"],
    nearbyPageIds: [],
    areaIds: [],
    handoffs: [],
    evidenceHash: "evidence",
    noveltyMatches: [],
  },
  createdAt: runningCampaign.createdAt,
  updatedAt: runningCampaign.updatedAt,
};
const readyQueue: CoverageCampaignQueue = {
  items: [readyItem],
  counts: { ready: 1, approved: 0, generating: 0 },
  staleRequeued: 0,
};

const emptyQueue: CoverageCampaignQueue = {
  items: [],
  counts: { ready: 0, approved: 0, generating: 0 },
  staleRequeued: 0,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("CoverageCampaignPanel", () => {
  it("launches with required bounds, displays remaining counters, queue, stale progress, and stops", async () => {
    const stopped = { ...runningCampaign, status: "stopped" as const, stopReason: "cancelled" };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ campaign: null, queue: { items: [], counts: { ready: 0, approved: 0, generating: 0 }, staleRequeued: 0 } }))
      .mockResolvedValueOnce(json({ campaign: runningCampaign }, 201))
      .mockResolvedValueOnce(json({ campaign: runningCampaign, queue: readyQueue }))
      .mockResolvedValueOnce(json({ campaign: stopped }))
      .mockResolvedValueOnce(json({ campaign: stopped, queue: readyQueue }));
    vi.stubGlobal("fetch", fetchMock);

    render(<CoverageCampaignPanel agent={agent} model="" effort="" />);
    const start = await screen.findByRole("button", { name: "Start Coverage campaign" });
    expect(screen.getByLabelText("Agent calls")).toHaveValue(8);
    expect(screen.getByLabelText("Estimated tokens")).toHaveValue(10000);
    expect(screen.getByLabelText("Elapsed minutes")).toHaveValue(30);
    expect(screen.getByLabelText("Queue stock")).toHaveValue(16);

    fireEvent.click(start);
    expect(await screen.findByText("1 / 3")).toBeInTheDocument();
    expect(screen.getByText("500 / 9500")).toBeInTheDocument();
    expect(screen.getByText("Stale requeued")).toBeInTheDocument();
    expect(screen.getAllByText("2")).toHaveLength(2);
    expect(screen.getByRole("region", { name: "Campaign proposal queue" })).toBeInTheDocument();
    expect(screen.getByText("1 / 16")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/outline/campaign",
      expect.objectContaining({ method: "POST", body: expect.stringContaining('"queueStock":16') }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Stop campaign" }));
    expect(await screen.findByRole("button", { name: "Start Coverage campaign" })).toBeInTheDocument();
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/outline/campaign",
        expect.objectContaining({ method: "DELETE" }),
      );
    });
  });

  it("sends a custom queue stock from the launch form", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ campaign: null, queue: emptyQueue }))
      .mockResolvedValueOnce(json({ campaign: runningCampaign }, 201))
      .mockResolvedValueOnce(json({ campaign: runningCampaign, queue: readyQueue }));
    vi.stubGlobal("fetch", fetchMock);

    render(<CoverageCampaignPanel agent={agent} model="" effort="" />);
    const start = await screen.findByRole("button", { name: "Start Coverage campaign" });
    fireEvent.change(screen.getByLabelText("Queue stock"), { target: { value: "3" } });
    fireEvent.click(start);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/outline/campaign",
        expect.objectContaining({ method: "POST", body: expect.stringContaining('"queueStock":3') }),
      );
    });
  });
  it("approves a ready queue item with the displayed review hash", async () => {
    const approvedQueue: CoverageCampaignQueue = {
      items: [{ ...readyItem, status: "approved" }],
      counts: { ready: 0, approved: 1, generating: 0 },
      staleRequeued: 0,
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ campaign: runningCampaign, queue: readyQueue }))
      .mockResolvedValueOnce(json({ campaign: runningCampaign, queue: approvedQueue }));
    vi.stubGlobal("fetch", fetchMock);

    render(<CoverageCampaignPanel agent={agent} model="" effort="" />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/outline/campaign/queue",
        expect.objectContaining({
          method: "POST",
          body: expect.stringContaining(readyItem.reviewHash),
        }),
      );
    });
    expect(await screen.findByText("Approved 1")).toBeInTheDocument();
  });

  it("hides approve and decline controls for a stopped campaign", async () => {
    const stopped = { ...runningCampaign, status: "stopped" as const, stopReason: "cancelled" };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      json({ campaign: stopped, queue: readyQueue }),
    ));

    render(<CoverageCampaignPanel agent={agent} model="" effort="" />);
    expect(await screen.findByRole("region", { name: "Campaign proposal queue" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Decline" })).not.toBeInTheDocument();
  });
  it("shows the API error while keeping the launch form usable", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ error: "No current project" }, 409));
    vi.stubGlobal("fetch", fetchMock);

    render(<CoverageCampaignPanel agent={agent} model="" effort="" />);

    expect(await screen.findByRole("alert")).toHaveTextContent("No current project");
    expect(screen.getByRole("button", { name: "Start Coverage campaign" })).toBeEnabled();
  });
});
