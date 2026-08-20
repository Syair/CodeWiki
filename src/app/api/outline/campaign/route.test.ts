import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@/lib/projects/registry";
import type { CoverageCampaignRecord } from "@/lib/wiki/coverage-campaign-store";

const REGISTERED: Project = {
  path: "/repo",
  name: "repo",
  addedAt: "2026-01-01T00:00:00.000Z",
};

const registry = vi.hoisted(() => ({
  getCurrentProject: vi.fn(),
  getProjectByPath: vi.fn(),
}));

const supervisor = vi.hoisted(() => ({
  inspectCoverageCampaign: vi.fn(),
  prepareCoverageCampaignResume: vi.fn(),
  confirmCoverageCampaignResume: vi.fn(),
  launchCoverageCampaign: vi.fn(),
  stopCoverageCampaignExecution: vi.fn(),
}));

vi.mock("@/lib/projects/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/projects/registry")>()),
  getCurrentProject: registry.getCurrentProject,
  getProjectByPath: registry.getProjectByPath,
}));

vi.mock("@/lib/wiki/coverage-campaign-supervisor", () => supervisor);

const { DELETE, GET, PATCH, POST } = await import("./route");

const campaign: CoverageCampaignRecord = {
  version: 1,
  id: "campaign-1",
  status: "running",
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
  createdAt: "2026-08-20T00:00:00.000Z",
  updatedAt: "2026-08-20T00:00:00.000Z",
  stoppedAt: null,
};

function request(body?: unknown): Request {
  return new Request("http://localhost/api/outline/campaign", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function patchRequest(body: unknown): Request {
  return new Request("http://localhost/api/outline/campaign", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  registry.getCurrentProject.mockResolvedValue(REGISTERED);
  registry.getProjectByPath.mockResolvedValue(REGISTERED);
  supervisor.inspectCoverageCampaign.mockResolvedValue(null);
  supervisor.prepareCoverageCampaignResume.mockResolvedValue({
    campaign: { ...campaign, status: "stopped", stopReason: "cancelled" },
    preview: {
      campaignId: campaign.id,
      stopReason: "cancelled",
      remaining: campaign.remaining,
      coverage: { totals: { files: 2, documented: 0, mapped: 1, unmapped: 1 }, gapCount: 1 },
      queue: { ready: 1, approved: 0, generating: 0 },
      demotedApprovalCount: 1,
      resumeToken: "b".repeat(64),
    },
  });
  supervisor.confirmCoverageCampaignResume.mockResolvedValue({ ...campaign, status: "running" });
  supervisor.launchCoverageCampaign.mockResolvedValue(campaign);
  supervisor.stopCoverageCampaignExecution.mockResolvedValue({
    ...campaign,
    status: "stopped",
    stopReason: "cancelled",
  });
});

describe("/api/outline/campaign", () => {
  it("reads the current durable campaign through project resolution", async () => {
    supervisor.inspectCoverageCampaign.mockResolvedValue(campaign);
    const response = await GET();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ campaign });
    expect(supervisor.inspectCoverageCampaign).toHaveBeenCalledWith({
      cwd: REGISTERED.path,
      wikiDir: expect.stringContaining(".codewiki"),
    });
  });

  it.each(["agentCalls", "estimatedTokens", "elapsedMinutes"])(
    "rejects a non-positive %s bound before launch",
    async (field) => {
      const body = {
        agentId: "codex",
        agentCalls: 4,
        estimatedTokens: 10_000,
        elapsedMinutes: 30,
        [field]: 0,
      };

      const response = await POST(request(body));

      expect(response.status).toBe(400);
      expect(supervisor.launchCoverageCampaign).not.toHaveBeenCalled();
    },
  );

  it.each([0, -1, 1.5])("rejects invalid queueStock %s before launch", async (queueStock) => {
    const response = await POST(request({
      agentId: "codex",
      agentCalls: 4,
      estimatedTokens: 10_000,
      elapsedMinutes: 30,
      queueStock,
    }));

    expect(response.status).toBe(400);
    expect(supervisor.launchCoverageCampaign).not.toHaveBeenCalled();
  });
  it("forwards a custom positive queueStock to the supervisor", async () => {
    const response = await POST(request({
      agentId: "codex",
      agentCalls: 4,
      estimatedTokens: 10_000,
      elapsedMinutes: 30,
      queueStock: 3,
    }));
    expect(response.status).toBe(201);
    expect(supervisor.launchCoverageCampaign).toHaveBeenCalledWith(expect.objectContaining({ queueStock: 3 }));
  });
  it("requires all three positive bounds and maps minutes to milliseconds", async () => {
    const response = await POST(
      request({
        agentId: "codex",
        model: "gpt-5",
        effort: "high",
        agentCalls: 4,
        estimatedTokens: 10_000,
        elapsedMinutes: 30,
      }),
    );

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ campaign });
    expect(supervisor.launchCoverageCampaign).toHaveBeenCalledWith({
      cwd: REGISTERED.path,
      wikiDir: expect.stringContaining(".codewiki"),
      agentId: "codex",
      model: "gpt-5",
      effort: "high",
      envelope: { agentCalls: 4, estimatedTokens: 10_000, elapsedMs: 1_800_000 },
      queueStock: undefined,
      scoutBudget: undefined,
      pageBudget: undefined,
    });
  });

  it("stops the selected project's campaign through the supervisor", async () => {
    const response = await DELETE();

    expect(response.status).toBe(200);
    expect((await response.json()).campaign.stopReason).toBe("cancelled");
    expect(supervisor.stopCoverageCampaignExecution).toHaveBeenCalledWith({
      cwd: REGISTERED.path,
      wikiDir: expect.stringContaining(".codewiki"),
      reason: "cancelled",
    });
  });
  it("prepares Resume with a semantic confirmation preview", async () => {
    const response = await PATCH(patchRequest({ op: "prepare-resume", campaignId: campaign.id }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.preview.demotedApprovalCount).toBe(1);
    expect(body.resumeToken).toBe("b".repeat(64));
    expect(supervisor.prepareCoverageCampaignResume).toHaveBeenCalledWith({
      cwd: REGISTERED.path,
      wikiDir: expect.stringContaining(".codewiki"),
      campaignId: campaign.id,
    });
    expect(supervisor.confirmCoverageCampaignResume).not.toHaveBeenCalled();
  });

  it("confirms Resume with the user-visible token", async () => {
    const response = await PATCH(patchRequest({
      op: "confirm-resume",
      campaignId: campaign.id,
      resumeToken: "b".repeat(64),
    }));
    expect(response.status).toBe(200);
    expect((await response.json()).campaign.status).toBe("running");
    expect(supervisor.confirmCoverageCampaignResume).toHaveBeenCalledWith({
      cwd: REGISTERED.path,
      wikiDir: expect.stringContaining(".codewiki"),
      campaignId: campaign.id,
      resumeToken: "b".repeat(64),
    });
  });
});
