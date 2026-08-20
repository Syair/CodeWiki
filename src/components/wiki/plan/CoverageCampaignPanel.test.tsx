import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../use-agents";
import { CoverageCampaignPanel, type CoverageCampaignView } from "./CoverageCampaignPanel";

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
  consumed: { agentCalls: 1, estimatedTokens: 500, elapsedMs: 60_000 },
  reserved: { agentCalls: 0, estimatedTokens: 0, elapsedMs: 0 },
  remaining: { agentCalls: 3, estimatedTokens: 9_500, elapsedMs: 1_740_000 },
  batchesRun: 2,
  createdAt: "2026-08-20T00:00:00.000Z",
  updatedAt: "2026-08-20T00:00:00.000Z",
  stoppedAt: null,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("CoverageCampaignPanel", () => {
  it("launches with required bounds, displays remaining counters, and stops", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ campaign: null }))
      .mockResolvedValueOnce(json({ campaign: runningCampaign }, 201))
      .mockResolvedValueOnce(json({ campaign: { ...runningCampaign, status: "stopped", stopReason: "cancelled" } }));
    vi.stubGlobal("fetch", fetchMock);

    render(<CoverageCampaignPanel agent={agent} model="" effort="" />);
    const start = await screen.findByRole("button", { name: "Start Coverage campaign" });
    expect(screen.getByLabelText("Agent calls")).toHaveValue(8);
    expect(screen.getByLabelText("Estimated tokens")).toHaveValue(10000);
    expect(screen.getByLabelText("Elapsed minutes")).toHaveValue(30);

    fireEvent.click(start);
    expect(await screen.findByText("1 / 3")).toBeInTheDocument();
    expect(screen.getByText("500 / 9500")).toBeInTheDocument();
    expect(screen.getByText("Batches")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/outline/campaign",
      expect.objectContaining({ method: "POST" }),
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

  it("shows the API error while keeping the launch form usable", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ error: "No current project" }, 409));
    vi.stubGlobal("fetch", fetchMock);

    render(<CoverageCampaignPanel agent={agent} model="" effort="" />);

    expect(await screen.findByRole("alert")).toHaveTextContent("No current project");
    expect(screen.getByRole("button", { name: "Start Coverage campaign" })).toBeEnabled();
  });
});
