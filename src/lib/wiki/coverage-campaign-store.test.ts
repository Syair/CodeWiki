import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createCoverageCampaign,
  DEFAULT_COVERAGE_CAMPAIGN_QUEUE_STOCK,
  readCoverageCampaign,
  refreshCoverageCampaign,
  reserveCoverageCampaignCall,
  settleCoverageCampaignCall,
  stopCoverageCampaign,
  type CoverageCampaignCounters,
} from "./coverage-campaign-store";

const envelope: CoverageCampaignCounters = {
  agentCalls: 2,
  estimatedTokens: 100,
  elapsedMs: 60_000,
};

describe("Coverage campaign store", () => {
  let wikiDir: string;

  beforeEach(async () => {
    wikiDir = await mkdtemp(join(tmpdir(), "codewiki-campaign-"));
  });

  afterEach(async () => {
    await rm(wikiDir, { recursive: true, force: true });
  });

  it("persists one singleton record and rejects concurrent active creates", async () => {
    const results = await Promise.allSettled([
      createCoverageCampaign(wikiDir, { agentId: "codex", envelope }),
      createCoverageCampaign(wikiDir, { agentId: "claude", envelope }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect((await readCoverageCampaign(wikiDir))?.agentId).toMatch(/codex|claude/);
  });

  it("defaults queue stock, accepts a custom positive stock, and rejects invalid stock", async () => {
    const defaultCampaign = await createCoverageCampaign(wikiDir, { agentId: "codex", envelope });
    expect(defaultCampaign.queueStock).toBe(DEFAULT_COVERAGE_CAMPAIGN_QUEUE_STOCK);
    await stopCoverageCampaign(wikiDir, "cancelled");

    const custom = await createCoverageCampaign(wikiDir, {
      agentId: "codex",
      envelope,
      queueStock: 3,
    });
    expect(custom.queueStock).toBe(3);
    await stopCoverageCampaign(wikiDir, "cancelled");

    for (const queueStock of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(createCoverageCampaign(wikiDir, { agentId: "codex", envelope, queueStock }))
        .rejects.toMatchObject({ code: "corrupt" });
    }
  });
  it("defaults queue stock when reading a v1 record that predates the field", async () => {
    const created = await createCoverageCampaign(wikiDir, { agentId: "codex", envelope });
    const path = join(wikiDir, ".cache", "coverage-campaign.json");
    const legacy = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    delete legacy.queueStock;
    await writeFile(path, JSON.stringify(legacy), "utf8");

    const read = await readCoverageCampaign(wikiDir);
    expect(read?.id).toBe(created.id);
    expect(read?.queueStock).toBe(DEFAULT_COVERAGE_CAMPAIGN_QUEUE_STOCK);
  });
  it("treats malformed durable state as no campaign and does not overwrite it", async () => {
    const cache = join(wikiDir, ".cache");
    const path = join(cache, "coverage-campaign.json");
    await mkdir(cache, { recursive: true });
    await writeFile(path, "not-json", "utf8");

    expect(await readCoverageCampaign(wikiDir)).toBeNull();
    await expect(createCoverageCampaign(wikiDir, { agentId: "codex", envelope })).rejects.toThrow(
      "corrupt",
    );
    expect(await readFile(path, "utf8")).toBe("not-json");
  });

  it("reserves before the call and settles with refund or a hard crossing stop", async () => {
    const campaign = await createCoverageCampaign(wikiDir, { agentId: "codex", envelope });
    const reservation = await reserveCoverageCampaignCall({
      wikiDir,
      campaignId: campaign.id,
      estimatedTokens: 40,
      now: Date.parse(campaign.createdAt) + 1,
    });
    expect(reservation.ok).toBe(true);
    expect((await readCoverageCampaign(wikiDir))?.reserved).toMatchObject({
      agentCalls: 1,
      estimatedTokens: 40,
    });

    const settled = await settleCoverageCampaignCall({
      wikiDir,
      campaignId: campaign.id,
      reservedTokens: 40,
      actualTokens: 20,
      durationMs: 10,
      now: Date.parse(campaign.createdAt) + 11,
    });
    expect(settled.crossedLimit).toBeNull();
    expect(settled.record?.consumed).toMatchObject({ agentCalls: 1, estimatedTokens: 20 });
    expect(settled.record?.reserved).toMatchObject({ agentCalls: 0, estimatedTokens: 0 });

    const second = await reserveCoverageCampaignCall({
      wikiDir,
      campaignId: campaign.id,
      estimatedTokens: 90,
      now: Date.parse(campaign.createdAt) + 12,
    });
    expect(second).toMatchObject({ ok: false, reason: "token-limit" });
    expect((await readCoverageCampaign(wikiDir))?.stopReason).toBe("token-limit");
  });

  it("preserves cancellation when an in-flight call settles over the token bound", async () => {
    const campaign = await createCoverageCampaign(wikiDir, { agentId: "codex", envelope });
    const reserved = await reserveCoverageCampaignCall({
      wikiDir,
      campaignId: campaign.id,
      estimatedTokens: 40,
      now: Date.parse(campaign.createdAt) + 1,
    });
    expect(reserved.ok).toBe(true);

    const stopped = await stopCoverageCampaign(
      wikiDir,
      "cancelled",
      Date.parse(campaign.createdAt) + 10,
    );
    const settled = await settleCoverageCampaignCall({
      wikiDir,
      campaignId: campaign.id,
      reservedTokens: 40,
      actualTokens: 10_000,
      durationMs: 100_000,
      now: Date.parse(campaign.createdAt) + 20,
    });

    expect(settled.crossedLimit).toBeNull();
    expect(settled.record?.status).toBe("stopped");
    expect(settled.record?.stopReason).toBe("cancelled");
    expect(settled.record?.stoppedAt).toBe(stopped?.stoppedAt);
    expect(settled.record?.reserved.agentCalls).toBe(0);
    expect(settled.record?.consumed.estimatedTokens).toBe(10_000);
  });

  it("refreshes elapsed from campaign wall-clock and stops at the deadline", async () => {
    const created = await createCoverageCampaign(wikiDir, {
      agentId: "codex",
      envelope: { ...envelope, elapsedMs: 1_000 },
      now: Date.parse("2026-08-20T00:00:00.000Z"),
    });
    const start = Date.parse(created.createdAt);
    const halfway = await refreshCoverageCampaign(wikiDir, start + 500);
    expect(halfway?.consumed.elapsedMs).toBe(500);
    expect(halfway?.remaining.elapsedMs).toBe(500);

    const expired = await refreshCoverageCampaign(wikiDir, start + 1_000);
    expect(expired?.status).toBe("stopped");
    expect(expired?.stopReason).toBe("time-limit");
    expect(expired?.consumed.elapsedMs).toBe(1_000);
    expect(expired?.remaining.elapsedMs).toBe(0);
  });

  it("keeps concurrent reservations within the call bound", async () => {
    const campaign = await createCoverageCampaign(wikiDir, {
      agentId: "codex",
      envelope: { ...envelope, agentCalls: 2 },
    });
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        reserveCoverageCampaignCall({
          wikiDir,
          campaignId: campaign.id,
          estimatedTokens: 10,
        }),
      ),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(2);
    expect(results.filter((result) => !result.ok)).toHaveLength(2);
    expect((await readCoverageCampaign(wikiDir))?.reserved.agentCalls).toBe(2);
  });
  it("stops idempotently and leaves the terminal reason durable", async () => {
    const campaign = await createCoverageCampaign(wikiDir, { agentId: "codex", envelope });
    const first = await stopCoverageCampaign(wikiDir, "cancelled");
    const second = await stopCoverageCampaign(wikiDir, "call-limit");
    expect(first?.id).toBe(campaign.id);
    expect(first?.stopReason).toBe("cancelled");
    expect(second).toEqual(first);
  });
});
