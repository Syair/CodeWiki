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
  prepareCoverageCampaignResume,
  resumeCoverageCampaign,
  isCoverageCampaignResumable,
  updateCoverageCampaign,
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

  it("charges only active intervals across repeated refresh and Resume", async () => {
    const start = Date.parse("2026-08-20T00:00:00.000Z");
    const created = await createCoverageCampaign(wikiDir, {
      agentId: "codex",
      envelope: { agentCalls: 3, estimatedTokens: 300, elapsedMs: 10_000 },
      now: start,
    });
    const first = await refreshCoverageCampaign(wikiDir, start + 1_000);
    const second = await refreshCoverageCampaign(wikiDir, start + 2_000);
    expect(first?.consumed.elapsedMs).toBe(1_000);
    expect(second?.consumed.elapsedMs).toBe(2_000);

    const stopped = await stopCoverageCampaign(wikiDir, "cancelled", start + 3_000);
    expect(stopped?.consumed.elapsedMs).toBe(3_000);
    expect(stopped?.activeStartedAt).toBeNull();
    expect(isCoverageCampaignResumable(stopped)).toBe(true);

    const resumed = await resumeCoverageCampaign(wikiDir, created.id, start + 100_000);
    expect(resumed?.id).toBe(created.id);
    expect(resumed?.createdAt).toBe(created.createdAt);
    expect(resumed?.consumed.elapsedMs).toBe(3_000);
    expect(resumed?.activeStartedAt).toBe(new Date(start + 100_000).toISOString());
    const afterResume = await refreshCoverageCampaign(wikiDir, start + 101_000);
    expect(afterResume?.consumed.elapsedMs).toBe(4_000);
    expect((await stopCoverageCampaign(wikiDir, "cancelled", start + 102_000))?.consumed.elapsedMs).toBe(5_000);
  });

  it("migrates an old active record without an interval anchor", async () => {
    const start = Date.parse("2026-08-20T00:00:00.000Z");
    await createCoverageCampaign(wikiDir, {
      agentId: "codex",
      envelope,
      now: start,
    });
    const path = join(wikiDir, ".cache", "coverage-campaign.json");
    const legacy = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    delete legacy.activeStartedAt;
    await writeFile(path, JSON.stringify(legacy), "utf8");

    const first = await refreshCoverageCampaign(wikiDir, start + 500);
    const second = await refreshCoverageCampaign(wikiDir, start + 1_000);
    expect(first?.consumed.elapsedMs).toBe(500);
    expect(second?.consumed.elapsedMs).toBe(1_000);
  });

  it("allows only resumable stop reasons with positive remaining bounds", async () => {
    for (const reason of ["application-restarted", "rate-limited", "cancelled"] as const) {
      await createCoverageCampaign(wikiDir, { agentId: "codex", envelope });
      const stopped = await stopCoverageCampaign(wikiDir, reason);
      expect(isCoverageCampaignResumable(stopped)).toBe(true);
    }
    for (const reason of ["call-limit", "token-limit", "time-limit", "no-work", "planning-error", "error"] as const) {
      await createCoverageCampaign(wikiDir, { agentId: "codex", envelope });
      const stopped = await stopCoverageCampaign(wikiDir, reason);
      expect(isCoverageCampaignResumable(stopped)).toBe(false);
    }
    await createCoverageCampaign(wikiDir, { agentId: "codex", envelope });
    const exhausted = await stopCoverageCampaign(wikiDir, "cancelled");
    const noRemaining = await updateCoverageCampaign(wikiDir, (record) => ({
      ...record,
      consumed: record.envelope,
      remaining: { agentCalls: 0, estimatedTokens: 0, elapsedMs: 0 },
    }));
    expect(isCoverageCampaignResumable(exhausted)).toBe(true);
    expect(isCoverageCampaignResumable(noRemaining)).toBe(false);
  });

  it("reconciles orphan reservations before Resume", async () => {
    const campaign = await createCoverageCampaign(wikiDir, {
      agentId: "codex",
      envelope: { agentCalls: 3, estimatedTokens: 300, elapsedMs: 10_000 },
    });
    const reserved = await reserveCoverageCampaignCall({
      wikiDir,
      campaignId: campaign.id,
      estimatedTokens: 40,
    });
    expect(reserved.ok).toBe(true);
    await stopCoverageCampaign(wikiDir, "application-restarted");
    const prepared = await prepareCoverageCampaignResume(wikiDir, campaign.id);
    expect(prepared?.reserved).toEqual({ agentCalls: 0, estimatedTokens: 0, elapsedMs: 0 });
    expect(prepared?.consumed.agentCalls).toBe(1);
    expect(prepared?.consumed.estimatedTokens).toBeGreaterThanOrEqual(40);
    expect(prepared?.remaining.agentCalls).toBe(2);
  });
});
