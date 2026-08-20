import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeAgent, type Agent } from "@/lib/agents";
import {
  createCoverageCampaign,
  readCoverageCampaign,
  stopCoverageCampaign,
  type CoverageCampaignCounters,
} from "./coverage-campaign-store";
import { activeCoverageCampaignAgent, campaignLimitedAgent } from "./coverage-campaign-agent";

const baseNow = Date.parse("2026-08-20T00:00:00.000Z");
const bounds: CoverageCampaignCounters = {
  agentCalls: 1,
  estimatedTokens: 100,
  elapsedMs: 60_000,
};

describe("Coverage campaign Agent envelope", () => {
  let wikiDir: string;

  beforeEach(async () => {
    wikiDir = await mkdtemp(join(tmpdir(), "codewiki-campaign-agent-"));
  });

  afterEach(async () => {
    await rm(wikiDir, { recursive: true, force: true });
  });

  it("rejects at call limit before the underlying Agent is invoked", async () => {
    const campaign = await createCoverageCampaign(wikiDir, {
      agentId: "fake",
      envelope: bounds,
      now: baseNow,
    });
    const underlying = createFakeAgent({ respond: ["ok", "second"] });
    const wrapped = campaignLimitedAgent(underlying, {
      wikiDir,
      campaignId: campaign.id,
      now: () => baseNow + 10,
      estimateTokens: () => 10,
    });

    await wrapped.invoke("first");
    await expect(wrapped.invoke("second")).rejects.toMatchObject({
      code: "call-limit",
    });
    expect(underlying.calls).toHaveLength(1);
  });

  it("rejects at token limit before the underlying Agent is invoked", async () => {
    const campaign = await createCoverageCampaign(wikiDir, {
      agentId: "fake",
      envelope: { ...bounds, agentCalls: 2, estimatedTokens: 9 },
      now: baseNow,
    });
    const underlying = createFakeAgent({ respond: ["never"] });
    const onLimit = vi.fn();
    const wrapped = campaignLimitedAgent(underlying, {
      wikiDir,
      campaignId: campaign.id,
      now: () => baseNow + 10,
      estimateTokens: () => 10,
      onLimit,
    });

    await expect(wrapped.invoke("too expensive")).rejects.toMatchObject({ code: "token-limit" });
    expect(underlying.calls).toHaveLength(0);
    expect(onLimit).toHaveBeenCalledWith("token-limit");
  });

  it("rejects at the elapsed deadline before the underlying Agent is invoked", async () => {
    const campaign = await createCoverageCampaign(wikiDir, {
      agentId: "fake",
      envelope: { ...bounds, elapsedMs: 60_000 },
      now: baseNow,
    });
    const underlying = createFakeAgent({ respond: ["never"] });
    const wrapped = campaignLimitedAgent(underlying, {
      wikiDir,
      campaignId: campaign.id,
      now: () => baseNow + 60_000,
      estimateTokens: () => 10,
    });

    await expect(wrapped.invoke("too late")).rejects.toMatchObject({ code: "time-limit" });
    expect(underlying.calls).toHaveLength(0);
    expect((await readCoverageCampaign(wikiDir))?.stopReason).toBe("time-limit");
  });

  it("fails closed for an expected campaign id after Stop instead of unwrapping", async () => {
    const campaign = await createCoverageCampaign(wikiDir, {
      agentId: "fake",
      envelope: bounds,
      now: baseNow,
    });
    const underlying = createFakeAgent({ respond: ["never"] });
    const wrapped = await activeCoverageCampaignAgent(underlying, {
      cwd: "ignored",
      wikiDir,
      expectedCampaignId: campaign.id,
      now: () => baseNow + 10,
    });
    await stopCoverageCampaign(wikiDir, "cancelled", baseNow + 1);

    await expect(wrapped.invoke("after Stop")).rejects.toMatchObject({ code: "not-active" });
    expect(underlying.calls).toHaveLength(0);
  });
  it("stops when actual provider/text usage crosses the token envelope", async () => {
    const campaign = await createCoverageCampaign(wikiDir, {
      agentId: "fake",
      envelope: { ...bounds, estimatedTokens: 20 },
      now: baseNow,
    });
    const underlying: Agent = createFakeAgent({ respond: [{ stdout: "x".repeat(200), code: 0 }] });
    const onLimit = vi.fn();
    const wrapped = campaignLimitedAgent(underlying, {
      wikiDir,
      campaignId: campaign.id,
      now: () => baseNow + 20,
      estimateTokens: () => 10,
      onLimit,
    });

    await wrapped.invoke("prompt");
    expect(onLimit).toHaveBeenCalledWith("token-limit");
    expect((await readCoverageCampaign(wikiDir))?.stopReason).toBe("token-limit");
  });
});
