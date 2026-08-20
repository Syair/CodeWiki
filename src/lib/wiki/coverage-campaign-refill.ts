/**
 * Campaign-owned scout-only stock refill (COD-188).
 *
 * This lane deliberately sits beside, rather than inside, Planning lifecycle:
 * it refreshes durable proposal backlog stock without creating a foreground
 * review/batching phase or generating Pages. Every Agent-facing operation gets
 * the campaign identity wrapper, so the COD-186 reservation envelope remains
 * the hard boundary for both scouts and a semantic merge.
 */

import { resolveAgent as resolveAgentImpl } from "@/lib/agents";
import { activeCoverageCampaignAgent } from "./coverage-campaign-agent";
import { buildCoverageGraph } from "./coverage";
import { scoutCacheDir } from "./layout";
import {
  buildPlanningSlices,
  progressByArea,
  selectPlanningSlices,
  type PlanningSlice,
} from "./planning-slices";
import {
  filterExhaustedSlices,
  recordExhaustedSlices,
  refreshSliceExhaustion,
  type RefreshedSliceExhaustion,
} from "./slice-exhaustion";
import {
  mergeScoutProposals,
  DEFAULT_PAGE_BUDGET,
  type MergeResult,
} from "./merge-run";
import {
  persistMergedProposals,
  readProposalBacklog,
  refreshProposalBacklog,
  type ProposalBacklogEntry,
} from "./proposal-backlog";
import {
  proposeSliceScout,
  runScouts,
  scoutEvidenceHashForSlice,
  withScoutCache,
  type ProposeSliceScout,
  type RunScoutsResult,
} from "./scout-run";
import { buildPlanningBrief } from "./planning-brief";
import { getPlanningDecisions } from "@/lib/projects/registry";
import {
  refreshCoverageCampaign,
  stopCoverageCampaign,
  type CoverageCampaignRecord,
  type CoverageCampaignStopReason,
} from "./coverage-campaign-store";


export type CoverageCampaignRefillLimitReason = Extract<
  CoverageCampaignStopReason,
  "call-limit" | "token-limit" | "time-limit"
>;

export type CoverageCampaignRefillResult =
  | {
      kind: "refilled";
      campaignId: string;
      selectedSliceIds: string[];
      scoutResults: number;
      proposalCount: number;
      readyCount: number;
      queueStock: number;
    }
  | {
      kind: "idle";
      campaignId: string;
      reason: "approved" | "stock-reached" | "no-eligible" | "aborted" | "scout-failed";
      readyCount: number;
      queueStock: number;
    }
  | {
      kind: "limit";
      campaignId: string;
      reason: CoverageCampaignRefillLimitReason;
    }
  | {
      kind: "error";
      campaignId: string;
      message: string;
    };

export type CoverageCampaignRefillDeps = {
  buildCoverageGraph: typeof buildCoverageGraph;
  loadDecisions: typeof getPlanningDecisions;
  resolveAgent: typeof resolveAgentImpl;
  runScouts: typeof runScouts;
  merge: typeof mergeScoutProposals;
  persist: typeof persistMergedProposals;
  recordExhaustion: typeof recordExhaustedSlices;
  refreshBacklog: typeof refreshProposalBacklog;
  hashSlice: typeof scoutEvidenceHashForSlice;
  propose: ProposeSliceScout;
  now: () => number;
};

const defaultDeps: CoverageCampaignRefillDeps = {
  buildCoverageGraph,
  loadDecisions: getPlanningDecisions,
  resolveAgent: resolveAgentImpl,
  runScouts,
  merge: mergeScoutProposals,
  persist: persistMergedProposals,
  recordExhaustion: recordExhaustedSlices,
  refreshBacklog: refreshProposalBacklog,
  hashSlice: scoutEvidenceHashForSlice,
  propose: proposeSliceScout,
  now: Date.now,
};

const DEFAULT_REFILL_SCOUT_BUDGET = 8;
const REFILL_HASH_CONCURRENCY = 8;

type ActiveCampaignCheck =
  | { active: true; campaign: CoverageCampaignRecord }
  | { active: false; campaign: CoverageCampaignRecord | null };

async function currentCampaign(
  wikiDir: string,
  campaignId: string,
  deps: CoverageCampaignRefillDeps,
): Promise<ActiveCampaignCheck> {
  const campaign = await refreshCoverageCampaign(wikiDir, deps.now());
  return campaign && campaign.id === campaignId &&
    (campaign.status === "running" || campaign.status === "waiting-review")
    ? { active: true, campaign }
    : { active: false, campaign };
}

async function currentEvidenceHashes(
  cwd: string,
  slices: readonly PlanningSlice[],
  hashSlice: typeof scoutEvidenceHashForSlice,
): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  let cursor = 0;
  const width = Math.min(REFILL_HASH_CONCURRENCY, Math.max(1, slices.length));
  const worker = async (): Promise<void> => {
    while (true) {
      const index = cursor++;
      if (index >= slices.length) return;
      const slice = slices[index];
      try {
        hashes.set(slice.id, await hashSlice(slice, cwd));
      } catch {
        // A failed fingerprint fails open: the persisted no-yield entry stays
        // eligible until a later refresh can verify its evidence.
      }
    }
  };
  await Promise.all(Array.from({ length: width }, () => worker()));
  return hashes;
}

function queueCounts(entries: readonly ProposalBacklogEntry[]): {
  ready: number;
  approved: number;
  generating: number;
} {
  return {
    ready: entries.filter((entry) => entry.status === "ready").length,
    approved: entries.filter((entry) => entry.status === "approved").length,
    generating: entries.filter((entry) => entry.status === "generating").length,
  };
}

function evidenceHashFor(
  hashes: ReadonlyMap<string, string>,
  slice: PlanningSlice,
): string {
  const hash = hashes.get(slice.id);
  if (!hash) throw new Error(`Evidence hash unavailable for ${slice.id}`);
  return hash;
}

async function limitResult(
  wikiDir: string,
  campaignId: string,
  reason: CoverageCampaignRefillLimitReason,
  now: number,
): Promise<CoverageCampaignRefillResult> {
  await stopCoverageCampaign(wikiDir, reason, now, campaignId);
  return { kind: "limit", campaignId, reason };
}

/**
 * Refill the durable campaign proposal queue without entering Planning.
 * Callers serialize this operation per campaign handle; the identity checks
 * before writes make a Stop/replacement race fail closed as well.
 */
export async function refillCoverageCampaignQueue(
  input: {
    cwd: string;
    wikiDir: string;
    campaignId: string;
    scoutBudget?: number;
    pageBudget?: number;
    signal?: AbortSignal;
  },
  injected?: Partial<CoverageCampaignRefillDeps>,
): Promise<CoverageCampaignRefillResult> {
  const deps = { ...defaultDeps, ...injected };
  const initial = await currentCampaign(input.wikiDir, input.campaignId, deps);
  if (!initial.active) {
    return {
      kind: "idle",
      campaignId: input.campaignId,
      reason: "aborted",
      readyCount: 0,
      queueStock: initial.campaign?.queueStock ?? 0,
    };
  }
  const campaign = initial.campaign;
  const graph = await deps.buildCoverageGraph({ cwd: input.cwd, wikiDir: input.wikiDir });
  const decisions = await deps.loadDecisions(input.cwd);
  const repositorySlices = buildPlanningSlices({
    gaps: graph.report.gaps,
    edges: graph.edges,
    areas: graph.report.areas,
    map: graph.map,
  });
  const hashes = await currentEvidenceHashes(input.cwd, repositorySlices, deps.hashSlice);
  let refreshedExhaustion: RefreshedSliceExhaustion;
  try {
    refreshedExhaustion = await refreshSliceExhaustion({
      wikiDir: input.wikiDir,
      slices: repositorySlices,
      evidenceHashFor: async (slice) => evidenceHashFor(hashes, slice),
    });
  } catch (error) {
    return {
      kind: "error",
      campaignId: input.campaignId,
      message: error instanceof Error ? error.message : "Could not refresh slice exhaustion.",
    };
  }
  const backlog = await deps.refreshBacklog({
    cwd: input.cwd,
    wikiDir: input.wikiDir,
    map: graph.map,
    liveGapFiles: graph.report.gaps.map((gap) => gap.path),
    slices: repositorySlices,
    decisions,
    preserveActiveStatuses: true,
  });
  const counts = queueCounts(backlog);
  if (counts.approved > 0) {
    return {
      kind: "idle",
      campaignId: campaign.id,
      reason: "approved",
      readyCount: counts.ready,
      queueStock: campaign.queueStock,
    };
  }
  if (counts.ready >= campaign.queueStock) {
    return {
      kind: "idle",
      campaignId: campaign.id,
      reason: "stock-reached",
      readyCount: counts.ready,
      queueStock: campaign.queueStock,
    };
  }
  if (input.signal?.aborted) {
    return {
      kind: "idle",
      campaignId: campaign.id,
      reason: "aborted",
      readyCount: counts.ready,
      queueStock: campaign.queueStock,
    };
  }

  const representedSliceIds = new Set(
    backlog
      .filter((entry) => entry.status === "ready" || entry.status === "approved" || entry.status === "generating")
      .flatMap((entry) => entry.evidence?.sourceSliceIds ?? []),
  );
  const liveSlices = filterExhaustedSlices(
    repositorySlices,
    refreshedExhaustion.store.entries,
    hashes,
  );
  const eligibleSlices = liveSlices.filter((slice) => !representedSliceIds.has(slice.id));
  const scoutBudget = Math.max(
    1,
    Math.min(
      Math.floor(input.scoutBudget ?? DEFAULT_REFILL_SCOUT_BUDGET),
      Math.max(1, campaign.queueStock - counts.ready),
    ),
  );
  const selected = selectPlanningSlices(eligibleSlices, {
    scoutBudget,
    progress: progressByArea(graph.report.areas),
  });
  if (selected.length === 0) {
    return {
      kind: "idle",
      campaignId: campaign.id,
      reason: "no-eligible",
      readyCount: counts.ready,
      queueStock: campaign.queueStock,
    };
  }

  const resolved = await deps.resolveAgent(
    campaign.agentId,
    campaign.model ?? undefined,
    campaign.effort ?? undefined,
  );
  if (!resolved.ok) {
    return {
      kind: "error",
      campaignId: campaign.id,
      message: resolved.message,
    };
  }
  let limitReason: CoverageCampaignRefillLimitReason | null = null;
  const controller = new AbortController();
  const signal = input.signal
    ? AbortSignal.any([input.signal, controller.signal])
    : controller.signal;
  const agent = await activeCoverageCampaignAgent(resolved.agent, {
    cwd: input.cwd,
    wikiDir: input.wikiDir,
    expectedCampaignId: campaign.id,
    now: deps.now,
    onLimit: (reason) => {
      if (reason === "call-limit" || reason === "token-limit" || reason === "time-limit") {
        limitReason = reason;
        controller.abort();
      }
    },
  });
  let scouts: RunScoutsResult;
  try {
    scouts = await deps.runScouts({
      slices: selected,
      agent,
      cwd: input.cwd,
      signal,
      propose: withScoutCache(deps.propose, {
        dir: scoutCacheDir(input.wikiDir),
      }),
    });
  } catch (error) {
    if (limitReason) return await limitResult(input.wikiDir, campaign.id, limitReason, deps.now());
    if (signal.aborted) {
      return {
        kind: "idle",
        campaignId: campaign.id,
        reason: "aborted",
        readyCount: counts.ready,
        queueStock: campaign.queueStock,
      };
    }
    return {
      kind: "error",
      campaignId: campaign.id,
      message: error instanceof Error ? error.message : "Campaign scout refill failed.",
    };
  }
  if (limitReason) return await limitResult(input.wikiDir, campaign.id, limitReason, deps.now());
  if (signal.aborted) {
    return {
      kind: "idle",
      campaignId: campaign.id,
      reason: "aborted",
      readyCount: counts.ready,
      queueStock: campaign.queueStock,
    };
  }
  if (scouts.results.length === 0) {
    return {
      kind: "idle",
      campaignId: campaign.id,
      reason: "scout-failed",
      readyCount: counts.ready,
      queueStock: campaign.queueStock,
    };
  }

  // The first fingerprint gates eligibility; re-read every successful scout's
  // scoped evidence immediately before merge so a source edit during Agent
  // work can never turn stale output into durable reviewable work.
  const currentSliceById = new Map(repositorySlices.map((slice) => [slice.id, slice]));
  const validResults: RunScoutsResult["results"] = [];
  const validSlices: PlanningSlice[] = [];
  for (const result of scouts.results) {
    const currentSlice = currentSliceById.get(result.sliceId);
    if (!currentSlice) continue;
    try {
      const liveHash = await deps.hashSlice(currentSlice, input.cwd);
      if (liveHash !== result.evidenceHash) continue;
      validResults.push({
        ...result,
        areaIds: currentSlice.areaIds,
        areaTitles: currentSlice.areaTitles,
        nearbyPages: currentSlice.nearbyPages,
      });
      validSlices.push(currentSlice);
    } catch {
      // A live read failure discards this scout for this refill. The next
      // supervisor observation can retry it once evidence is readable.
    }
  }
  if (validResults.length === 0) {
    return {
      kind: "idle",
      campaignId: campaign.id,
      reason: "scout-failed",
      readyCount: counts.ready,
      queueStock: campaign.queueStock,
    };
  }
  const current = await currentCampaign(input.wikiDir, input.campaignId, deps);
  if (!current.active) {
    return {
      kind: "idle",
      campaignId: campaign.id,
      reason: "aborted",
      readyCount: counts.ready,
      queueStock: campaign.queueStock,
    };
  }
  const brief = buildPlanningBrief({
    map: graph.map,
    focusFiles: validSlices.flatMap((slice) => slice.seedGaps),
    focusAreaIds: validSlices.flatMap((slice) => slice.areaIds),
  });
  let merged: MergeResult;
  try {
    merged = await deps.merge({
      scouts: validResults,
      slices: validSlices,
      existingTitles: graph.map.pages.map((page) => page.title),
      existingMap: graph.map,
      planningBrief: brief.text,
      activeDecisions: decisions,
      agent,
      pageBudget: Math.min(
        Math.max(1, Math.floor(input.pageBudget ?? DEFAULT_PAGE_BUDGET)),
        Math.max(1, campaign.queueStock - counts.ready),
      ),
      cwd: input.cwd,
      signal,
    });
  } catch (error) {
    if (limitReason) return await limitResult(input.wikiDir, campaign.id, limitReason, deps.now());
    if (signal.aborted) {
      return {
        kind: "idle",
        campaignId: campaign.id,
        reason: "aborted",
        readyCount: counts.ready,
        queueStock: campaign.queueStock,
      };
    }
    return {
      kind: "error",
      campaignId: campaign.id,
      message: error instanceof Error ? error.message : "Campaign merge failed.",
    };
  }
  if (limitReason) return await limitResult(input.wikiDir, campaign.id, limitReason, deps.now());
  if (signal.aborted) {
    return {
      kind: "idle",
      campaignId: campaign.id,
      reason: "aborted",
      readyCount: counts.ready,
      queueStock: campaign.queueStock,
    };
  }
  if (!merged.ok) {
    return {
      kind: "error",
      campaignId: campaign.id,
      message: merged.error,
    };
  }

  const beforePersist = await currentCampaign(input.wikiDir, input.campaignId, deps);
  if (!beforePersist.active) {
    return {
      kind: "idle",
      campaignId: campaign.id,
      reason: "aborted",
      readyCount: counts.ready,
      queueStock: campaign.queueStock,
    };
  }
  let proposalCount = 0;
  try {
    if (signal.aborted) {
      return {
        kind: "idle",
        campaignId: campaign.id,
        reason: "aborted",
        readyCount: counts.ready,
        queueStock: campaign.queueStock,
      };
    }
    if (merged.pages.length > 0) {
      const drafts = await deps.persist({
        cwd: input.cwd,
        wikiDir: input.wikiDir,
        proposals: merged.pages,
        scouts: validResults,
        slices: validSlices,
      });
      proposalCount = drafts.length;
    }
    // A successful merge, including an active-decision-hidden empty result,
    // is the only refill observation allowed to exhaust successful scouts.
    if (signal.aborted) {
      return {
        kind: "idle",
        campaignId: campaign.id,
        reason: "aborted",
        readyCount: counts.ready,
        queueStock: campaign.queueStock,
      };
    }
    const beforeExhaustion = await currentCampaign(input.wikiDir, input.campaignId, deps);
    if (!beforeExhaustion.active) {
      return {
        kind: "idle",
        campaignId: campaign.id,
        reason: "aborted",
        readyCount: counts.ready,
        queueStock: campaign.queueStock,
      };
    }
    const survivingSliceIds = new Set(
      merged.pages.flatMap((page) => page.evidence.sourceSliceIds),
    );
    await deps.recordExhaustion({
      wikiDir: input.wikiDir,
      scouts: validResults,
      survivingSliceIds,
      now: new Date(deps.now()).toISOString(),
    });
  } catch (error) {
    return {
      kind: "error",
      campaignId: campaign.id,
      message: error instanceof Error ? error.message : "Could not persist campaign refill.",
    };
  }

  let readyCount = counts.ready + proposalCount;
  try {
    const latestBacklog = await readProposalBacklog(input.wikiDir);
    readyCount = queueCounts(latestBacklog).ready;
  } catch {
    // The write already succeeded; keep the conservative local count if a
    // follow-up read is temporarily unavailable.
  }

  return {
    kind: "refilled",
    campaignId: campaign.id,
    selectedSliceIds: validSlices.map((slice) => slice.id),
    scoutResults: validResults.length,
    proposalCount,
    readyCount,
    queueStock: campaign.queueStock,
  };
}
