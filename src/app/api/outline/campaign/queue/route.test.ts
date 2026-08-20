import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@/lib/projects/registry";

const REGISTERED: Project = {
  path: "/repo",
  name: "repo",
  addedAt: "2026-01-01T00:00:00.000Z",
};

const registry = vi.hoisted(() => ({
  getCurrentProject: vi.fn(),
  getProjectByPath: vi.fn(),
}));
const proposals = vi.hoisted(() => ({
  approveCampaignProposal: vi.fn(),
  declineCampaignProposal: vi.fn(),
  inspectCampaignProposalQueue: vi.fn(),
  refreshCampaignProposalQueue: vi.fn(),
}));
const store = vi.hoisted(() => ({
  incrementCoverageCampaignStaleRequeued: vi.fn(),
  readCoverageCampaign: vi.fn(),
  resumeCoverageCampaignForApproval: vi.fn(),
}));
const supervisor = vi.hoisted(() => ({
  inspectCoverageCampaign: vi.fn(),
  wakeCoverageCampaignSupervisor: vi.fn(),
}));

vi.mock("@/lib/projects/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/projects/registry")>()),
  getCurrentProject: registry.getCurrentProject,
  getProjectByPath: registry.getProjectByPath,
}));
vi.mock("@/lib/wiki/coverage-campaign-proposals", () => proposals);
vi.mock("@/lib/wiki/coverage-campaign-store", () => store);
vi.mock("@/lib/wiki/coverage-campaign-supervisor", () => supervisor);

const { GET, POST } = await import("./route");

const campaign = {
  version: 1 as const,
  id: "campaign-1",
  status: "waiting-review" as const,
  stopReason: null,
  agentId: "codex",
  model: null,
  effort: null,
  envelope: { agentCalls: 4, estimatedTokens: 10_000, elapsedMs: 120_000 },
  queueStock: 16,
  consumed: { agentCalls: 0, estimatedTokens: 0, elapsedMs: 0 },
  reserved: { agentCalls: 0, estimatedTokens: 0, elapsedMs: 0 },
  remaining: { agentCalls: 4, estimatedTokens: 10_000, elapsedMs: 120_000 },
  batchesRun: 1,
  staleRequeued: 0,
  createdAt: "2026-08-20T00:00:00.000Z",
  updatedAt: "2026-08-20T00:00:00.000Z",
  stoppedAt: null,
};
const item = {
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
  createdAt: campaign.createdAt,
  updatedAt: campaign.updatedAt,
};
const queue = {
  items: [item],
  counts: { ready: 1, approved: 0, generating: 0 },
  staleRequeued: 0,
};

function post(body: unknown): Request {
  return new Request("http://localhost/api/outline/campaign/queue", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  registry.getCurrentProject.mockResolvedValue(REGISTERED);
  registry.getProjectByPath.mockResolvedValue(REGISTERED);
  supervisor.inspectCoverageCampaign.mockResolvedValue(campaign);
  supervisor.wakeCoverageCampaignSupervisor.mockResolvedValue(undefined);
  proposals.refreshCampaignProposalQueue.mockResolvedValue(queue);
  proposals.inspectCampaignProposalQueue.mockResolvedValue(queue);
  proposals.approveCampaignProposal.mockResolvedValue({ ...item, status: "approved" });
  proposals.declineCampaignProposal.mockResolvedValue(null);
  store.readCoverageCampaign.mockResolvedValue(campaign);
  store.resumeCoverageCampaignForApproval.mockResolvedValue(campaign);
});

describe("/api/outline/campaign/queue", () => {
  it("returns live queue counts and review hashes for an active campaign", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ campaign, queue });
    expect(proposals.refreshCampaignProposalQueue).toHaveBeenCalledWith({
      cwd: REGISTERED.path,
      wikiDir: expect.stringContaining(".codewiki"),
      campaignId: campaign.id,
    });
  });

  it("passes the user-visible hash through approve CAS and wakes the supervisor", async () => {
    const response = await POST(post({
      op: "approve",
      campaignId: campaign.id,
      proposalId: item.id,
      reviewHash: item.reviewHash,
    }));
    expect(response.status).toBe(200);
    expect(proposals.approveCampaignProposal).toHaveBeenCalledWith(expect.objectContaining({
      cwd: REGISTERED.path,
      campaignId: campaign.id,
      proposalId: item.id,
      reviewHash: item.reviewHash,
    }));
    expect(store.resumeCoverageCampaignForApproval).toHaveBeenCalledWith(
      expect.stringContaining(".codewiki"),
      expect.any(Number),
      campaign.id,
    );
    expect(supervisor.wakeCoverageCampaignSupervisor).toHaveBeenCalledWith(expect.stringContaining(".codewiki"));
  });

  it("uses the existing decision reason for decline and validates hash shape", async () => {
    const response = await POST(post({
      op: "decline",
      campaignId: campaign.id,
      proposalId: item.id,
      reviewHash: item.reviewHash,
      reason: "defer",
    }));
    expect(response.status).toBe(200);
    expect(proposals.declineCampaignProposal).toHaveBeenCalledWith(expect.objectContaining({ reason: "defer" }));

    const invalid = await POST(post({
      op: "approve",
      campaignId: campaign.id,
      proposalId: item.id,
      reviewHash: "old",
    }));
    expect(invalid.status).toBe(400);
  });
  it.each(["defer", "not-useful", "duplicate"] as const)("wakes the supervisor after %s decline", async (reason) => {
    const response = await POST(post({
      op: "decline",
      campaignId: campaign.id,
      proposalId: item.id,
      reviewHash: item.reviewHash,
      reason,
      ...(reason === "duplicate" ? { matchedPageId: "page-existing" } : {}),
    }));
    expect(response.status).toBe(200);
    expect(proposals.declineCampaignProposal).toHaveBeenCalledWith(expect.objectContaining({ reason }));
    expect(supervisor.wakeCoverageCampaignSupervisor).toHaveBeenCalledWith(expect.stringContaining(".codewiki"));
  });
});
