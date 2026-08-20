import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeAgent, type Agent } from "@/lib/agents";
import { buildRoutingMap } from "./routing-map";
import { buildPlanningSlices, type PlanningSlice } from "./planning-slices";
import {
  createCoverageCampaign,
  readCoverageCampaign,
  type CoverageCampaignRecord,
} from "./coverage-campaign-store";
import {
  recordExhaustedSlices,
  readSliceExhaustion,
} from "./slice-exhaustion";
import {
  refillCoverageCampaignQueue,
  type CoverageCampaignRefillDeps,
} from "./coverage-campaign-refill";
import type { CoverageGraph } from "./coverage";
import type { ProposalBacklogEntry } from "./proposal-backlog";
import type { ScoutResult } from "./scout-run";

const roots: string[] = [];

function graph(): CoverageGraph {
  return {
    report: {
      totals: { files: 1, documented: 0, mapped: 1, unmapped: 0 },
      areas: [],
      files: [],
      gaps: [{ path: "src/a.ts", tier: "mapped", degree: 1, area: null }],
    },
    edges: [],
    map: buildRoutingMap([]),
  };
}

function readyEntry(id: string): ProposalBacklogEntry {
  return {
    id,
    origin: "agent",
    title: id,
    type: "module",
    purpose: id,
    topic: id,
    candidate_references: [{ kind: "file", path: "src/a.ts" }],
    evidence: {
      sourceSliceIds: ["area:unmapped"],
      targetFiles: ["src/a.ts"],
      nearbyPageIds: [],
      areaIds: [],
      handoffs: [],
      evidenceHash: id,
      noveltyMatches: [],
    },
    status: "ready",
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    sourceFiles: ["src/a.ts"],
    sourceHashes: { "src/a.ts": "hash" },
    sliceEvidenceHashes: { "area:unmapped": "hash" },
    localEvidenceHashes: { "area:unmapped": "local" },
    forcedParent: null,
  };
}

function scoutFor(slice: PlanningSlice, evidenceHash: string): ScoutResult {
  return {
    sliceId: slice.id,
    kind: slice.kind,
    areaIds: slice.areaIds,
    areaTitles: slice.areaTitles,
    nearbyPages: slice.nearbyPages,
    evidenceHash,
    candidates: [],
    handoffs: [],
  };
}

function baseDeps(input: {
  graph: CoverageGraph;
  agent: Agent;
  hash: () => string;
  entries?: ProposalBacklogEntry[];
  runScouts: CoverageCampaignRefillDeps["runScouts"];
  merge?: CoverageCampaignRefillDeps["merge"];
  persist?: CoverageCampaignRefillDeps["persist"];
}): CoverageCampaignRefillDeps {
  return {
    buildCoverageGraph: async () => input.graph,
    loadDecisions: async () => [],
    resolveAgent: async () => ({ ok: true as const, agent: input.agent }),
    runScouts: input.runScouts,
    merge: input.merge ?? (async () => ({ ok: true as const, pages: [], hiddenByDecisions: 0 })),
    persist: input.persist ?? (async () => []),
    recordExhaustion: recordExhaustedSlices,
    refreshBacklog: async () => input.entries ?? [],
    hashSlice: async () => input.hash(),
    propose: async () => ({ ok: false as const, error: "unused" }),
    now: Date.now,
  };
}

async function campaign(wikiDir: string, queueStock: number): Promise<CoverageCampaignRecord> {
  return createCoverageCampaign(wikiDir, {
    id: "campaign-refill",
    agentId: "fake",
    queueStock,
    envelope: { agentCalls: 10, estimatedTokens: 100_000, elapsedMs: 120_000 },
  });
}

beforeEach(async () => {
  const cwd = await (await import("node:fs/promises")).mkdtemp(join(tmpdir(), "codewiki-refill-"));
  roots.push(cwd);
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await (await import("node:fs/promises")).rm(root, { recursive: true, force: true });
  }
});

describe("coverage campaign refill", () => {
  it("scouts below stock through the campaign adapter and records a successful no-yield", async () => {
    const cwd = roots[roots.length - 1];
    const wikiDir = join(cwd, ".codewiki");
    await campaign(wikiDir, 2);
    const agentCalls: string[] = [];
    const agent = createFakeAgent({ respond: "ok" });
    const runScouts: CoverageCampaignRefillDeps["runScouts"] = async ({ slices, agent: limited }) => {
      await limited.invoke("scout");
      agentCalls.push("scout");
      return { results: slices.map((slice) => scoutFor(slice, "hash")), failures: [] };
    };
    const merge: CoverageCampaignRefillDeps["merge"] = async ({ agent: limited }) => {
      await limited.invoke("merge");
      agentCalls.push("merge");
      return { ok: true, pages: [], hiddenByDecisions: 0 };
    };
    const result = await refillCoverageCampaignQueue(
      { cwd, wikiDir, campaignId: "campaign-refill", scoutBudget: 1, pageBudget: 8 },
      baseDeps({ graph: graph(), agent, hash: () => "hash", runScouts, merge }),
    );

    expect(result.kind).toBe("refilled");
    expect(agentCalls).toEqual(["scout", "merge"]);
    const counters = await readCoverageCampaign(wikiDir);
    expect(counters?.consumed.agentCalls).toBe(2);
    expect(counters?.consumed.estimatedTokens).toBeGreaterThan(0);
    expect(counters?.consumed.elapsedMs).toBeGreaterThanOrEqual(0);
    const stored = await readSliceExhaustion(wikiDir);
    expect(stored.entries).toHaveLength(1);
    expect(stored.entries[0].evidenceHash).toBe("hash");
  });

  it("does not invoke an Agent when ready stock is already at the bound", async () => {
    const cwd = roots[roots.length - 1];
    const wikiDir = join(cwd, ".codewiki");
    await campaign(wikiDir, 1);
    const resolveAgent = vi.fn(async () => ({
      ok: true as const,
      agent: createFakeAgent({ respond: "unused" }),
    }));
    const runScouts = vi.fn<CoverageCampaignRefillDeps["runScouts"]>(async () => ({ results: [], failures: [] }));
    const deps = baseDeps({
      graph: graph(),
      agent: createFakeAgent({ respond: "unused" }),
      hash: () => "hash",
      entries: [readyEntry("ready")],
      runScouts,
    });
    deps.resolveAgent = resolveAgent;
    const result = await refillCoverageCampaignQueue(
      { cwd, wikiDir, campaignId: "campaign-refill" },
      deps,
    );

    expect(result).toMatchObject({ kind: "idle", reason: "stock-reached", readyCount: 1 });
    expect(resolveAgent).not.toHaveBeenCalled();
    expect(runScouts).not.toHaveBeenCalled();
  });

  it("filters unchanged exhaustion and revives the slice after evidence changes", async () => {
    const cwd = roots[roots.length - 1];
    const wikiDir = join(cwd, ".codewiki");
    await campaign(wikiDir, 1);
    const [slice] = buildPlanningSlices({
      gaps: graph().report.gaps,
      edges: graph().edges,
      areas: graph().report.areas,
      map: graph().map,
    });
    expect(slice).toBeDefined();
    let hash = "hash-1";
    const runScouts = vi.fn<CoverageCampaignRefillDeps["runScouts"]>(async ({ slices }) => ({
      results: slices.map((item) => scoutFor(item, hash)),
      failures: [],
    }));
    const deps = baseDeps({
      graph: graph(),
      agent: createFakeAgent({ respond: "unused" }),
      hash: () => hash,
      runScouts,
    });
    await recordExhaustedSlices({
      wikiDir,
      scouts: [{ sliceId: slice.id, evidenceHash: hash }],
      survivingSliceIds: [],
    });

    const skipped = await refillCoverageCampaignQueue(
      { cwd, wikiDir, campaignId: "campaign-refill" },
      deps,
    );
    expect(skipped).toMatchObject({ kind: "idle", reason: "no-eligible" });
    expect(runScouts).not.toHaveBeenCalled();

    hash = "hash-2";
    const revived = await refillCoverageCampaignQueue(
      { cwd, wikiDir, campaignId: "campaign-refill" },
      deps,
    );
    expect(revived.kind).toBe("refilled");
    expect(runScouts).toHaveBeenCalledTimes(1);
  });

  it("preserves durable consumption counters after scout and merge calls", async () => {
    const cwd = roots[roots.length - 1];
    const wikiDir = join(cwd, ".codewiki");
    await campaign(wikiDir, 2);
    const agent = createFakeAgent({ respond: "ok" });
    const runScouts: CoverageCampaignRefillDeps["runScouts"] = async ({ slices, agent: limited }) => {
      await limited.invoke("scout");
      return { results: slices.map((slice) => scoutFor(slice, "hash")), failures: [] };
    };
    const merge: CoverageCampaignRefillDeps["merge"] = async ({ agent: limited }) => {
      await limited.invoke("merge");
      return { ok: true, pages: [], hiddenByDecisions: 0 };
    };
    await refillCoverageCampaignQueue(
      { cwd, wikiDir, campaignId: "campaign-refill", scoutBudget: 1 },
      baseDeps({ graph: graph(), agent, hash: () => "hash", runScouts, merge }),
    );
    const record = await readCoverageCampaign(wikiDir);
    expect(record?.consumed.agentCalls).toBe(2);
    expect(record?.consumed.estimatedTokens).toBeGreaterThan(0);
    expect(record?.remaining.agentCalls).toBe(8);
  });

  it("stops the refill at the call bound before a second underlying invoke", async () => {
    const cwd = roots[roots.length - 1];
    const wikiDir = join(cwd, ".codewiki");
    await createCoverageCampaign(wikiDir, {
      id: "campaign-refill",
      agentId: "fake",
      queueStock: 2,
      envelope: { agentCalls: 1, estimatedTokens: 100_000, elapsedMs: 120_000 },
    });
    const agent = createFakeAgent({ respond: "ok" });
    const runScouts: CoverageCampaignRefillDeps["runScouts"] = async ({ slices, agent: limited }) => {
      await limited.invoke("scout");
      return { results: slices.map((slice) => scoutFor(slice, "hash")), failures: [] };
    };
    const merge: CoverageCampaignRefillDeps["merge"] = async ({ agent: limited }) => {
      await limited.invoke("merge");
      return { ok: true, pages: [], hiddenByDecisions: 0 };
    };
    const result = await refillCoverageCampaignQueue(
      { cwd, wikiDir, campaignId: "campaign-refill", scoutBudget: 1 },
      baseDeps({ graph: graph(), agent, hash: () => "hash", runScouts, merge }),
    );
    expect(result).toMatchObject({ kind: "limit", reason: "call-limit" });
    expect(agent.calls).toHaveLength(1);
    expect((await readCoverageCampaign(wikiDir))?.stopReason).toBe("call-limit");
  });

  it("stops at the token bound before invoking the underlying scout Agent", async () => {
    const cwd = roots[roots.length - 1];
    const wikiDir = join(cwd, ".codewiki");
    await createCoverageCampaign(wikiDir, {
      id: "campaign-refill",
      agentId: "fake",
      queueStock: 2,
      envelope: { agentCalls: 10, estimatedTokens: 1, elapsedMs: 120_000 },
    });
    const agent = createFakeAgent({ respond: "ok" });
    const runScouts: CoverageCampaignRefillDeps["runScouts"] = async ({ slices, agent: limited }) => {
      await limited.invoke("scout");
      return { results: slices.map((slice) => scoutFor(slice, "hash")), failures: [] };
    };
    const result = await refillCoverageCampaignQueue(
      { cwd, wikiDir, campaignId: "campaign-refill", scoutBudget: 1 },
      baseDeps({ graph: graph(), agent, hash: () => "hash", runScouts }),
    );
    expect(result).toMatchObject({ kind: "limit", reason: "token-limit" });
    expect(agent.calls).toHaveLength(0);
    expect((await readCoverageCampaign(wikiDir))?.stopReason).toBe("token-limit");
  });

  it("refreshes an expired deadline before any refill Agent call", async () => {
    const cwd = roots[roots.length - 1];
    const wikiDir = join(cwd, ".codewiki");
    const createdAt = Date.now() - 10;
    await createCoverageCampaign(wikiDir, {
      id: "campaign-refill",
      agentId: "fake",
      queueStock: 2,
      envelope: { agentCalls: 10, estimatedTokens: 100_000, elapsedMs: 1 },
      now: createdAt,
    });
    const agent = createFakeAgent({ respond: "ok" });
    const runScouts = vi.fn<CoverageCampaignRefillDeps["runScouts"]>(async () => ({ results: [], failures: [] }));
    const result = await refillCoverageCampaignQueue(
      { cwd, wikiDir, campaignId: "campaign-refill" },
      baseDeps({ graph: graph(), agent, hash: () => "hash", runScouts }),
    );
    expect(result).toMatchObject({ kind: "idle", reason: "aborted" });
    expect(runScouts).not.toHaveBeenCalled();
    expect((await readCoverageCampaign(wikiDir))?.stopReason).toBe("time-limit");
  });

  it("discards a scout whose evidence changes before merge", async () => {
    const cwd = roots[roots.length - 1];
    const wikiDir = join(cwd, ".codewiki");
    await campaign(wikiDir, 1);
    let hash = "hash-1";
    const agent = createFakeAgent({ respond: "ok" });
    const runScouts: CoverageCampaignRefillDeps["runScouts"] = async ({ slices, agent: limited }) => {
      await limited.invoke("scout");
      hash = "hash-2";
      return { results: slices.map((slice) => scoutFor(slice, "hash-1")), failures: [] };
    };
    const merge = vi.fn<CoverageCampaignRefillDeps["merge"]>(async () => ({ ok: true, pages: [], hiddenByDecisions: 0 }));
    const result = await refillCoverageCampaignQueue(
      { cwd, wikiDir, campaignId: "campaign-refill" },
      baseDeps({ graph: graph(), agent, hash: () => hash, runScouts, merge }),
    );
    expect(result).toMatchObject({ kind: "idle", reason: "scout-failed" });
    expect(merge).not.toHaveBeenCalled();
    expect((await readSliceExhaustion(wikiDir)).entries).toHaveLength(0);
  });
});
