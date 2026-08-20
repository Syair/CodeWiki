/** Campaign-scoped proposal review, CAS approval, and stale requeue (COD-187). */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getPlanningDecisions, savePlanningDecision } from "@/lib/projects/registry";
import { buildCoverageGraph, type CoverageGraph } from "./coverage";
import type { ProposalEvidence } from "./proposal-evidence";
import {
  mutateProposalBacklog,
  proposalLocalEvidenceHash,
  proposalReviewHash,
  readProposalBacklog,
  type ProposalBacklogEntry,
} from "./proposal-backlog";
import {
  activeDecisionFor,
  makePlanningDecision,
  type PlanningDecision,
  type PlanningDecisionReason,
} from "./planning-decisions";
import { buildPlanningSlices } from "./planning-slices";
import { hashSliceFiles } from "./scout-cache";
import { scoutEvidenceHashForSlice } from "./scout-run";
import { getState, patchState } from "./outline-state";
import { refreshCoverageCampaign } from "./coverage-campaign-store";

export const CAMPAIGN_QUEUE_STATUSES = ["ready", "approved", "generating"] as const;
export type CampaignQueueStatus = (typeof CAMPAIGN_QUEUE_STATUSES)[number];

export type CampaignProposalQueueItem = Pick<
  ProposalBacklogEntry,
  "id" | "title" | "type" | "status" | "createdAt" | "updatedAt"
> & {
  status: CampaignQueueStatus;
  reviewHash: string;
  purpose: string;
  topic: string;
  candidateReferences: ProposalBacklogEntry["candidate_references"];
  areaFiles: string[];
  targetFiles: string[];
  sourceSliceIds: string[];
  evidence: ProposalEvidence;
};

export type CampaignProposalQueueCounts = {
  ready: number;
  approved: number;
  generating: number;
};

export type CampaignProposalQueueSnapshot = {
  items: CampaignProposalQueueItem[];
  counts: CampaignProposalQueueCounts;
  staleRequeued: number;
  /** Approved entries demoted by a live Planning decision during refresh. */
  demotedApprovals?: number;
};

export class CoverageCampaignProposalError extends Error {
  readonly staleIds: string[];

  constructor(
    readonly code: "bad-request" | "conflict" | "not-found" | "internal",
    message: string,
    staleIds: readonly string[] = [],
  ) {
    super(message);
    this.name = "CoverageCampaignProposalError";
    this.staleIds = [...staleIds];
  }
}

type ReviewContext = {
  reviewHash: string;
  sourceHashes: Record<string, string>;
  sliceEvidenceHashes: Record<string, string>;
  localEvidenceHashes: Record<string, string>;
  parentEvidence: unknown;
  liveTargetFiles: string[];
  decisionEvidence: unknown;
  decision: PlanningDecision | null;
};

export type CampaignProposalQueueDeps = {
  buildCoverageGraph: typeof buildCoverageGraph;
  loadDecisions: typeof getPlanningDecisions;
  saveDecision: (path: string, decision: PlanningDecision) => Promise<unknown>;
  readBacklog: typeof readProposalBacklog;
  hashSourceFiles: (cwd: string, files: readonly string[]) => Promise<Record<string, string>>;
  hashSlice: typeof scoutEvidenceHashForSlice;
  /** Test seam for a deterministic mutation between the advisory read and CAS. */
  beforeGenerationClaim?: () => Promise<void>;
};

const defaultDeps: CampaignProposalQueueDeps = {
  buildCoverageGraph,
  loadDecisions: getPlanningDecisions,
  saveDecision: async (path, decision) => { await savePlanningDecision(path, decision); },
  readBacklog: readProposalBacklog,
  hashSourceFiles: async (cwd, files) =>
    hashSliceFiles(files, (path) => readFile(join(cwd, path), "utf8")),
  hashSlice: scoutEvidenceHashForSlice,
};

function activeCampaignStatus(status: string | undefined): boolean {
  return status === "running" || status === "waiting-review";
}

function decisionEvidence(decision: PlanningDecision | null): unknown {
  if (!decision) return null;
  return {
    key: decision.key,
    reason: decision.reason,
    matchedPageId: decision.matchedPageId ?? null,
    evidenceHash: decision.evidenceHash,
    createdAt: decision.createdAt,
  };
}

function parentEvidence(graph: CoverageGraph, entry: ProposalBacklogEntry): unknown {
  if (!entry.forcedParent) return null;
  const page = graph.map.pages.find((candidate) => candidate.id === entry.forcedParent);
  if (!page) return { id: entry.forcedParent, missing: true };
  return {
    id: page.id,
    title: page.title,
    type: page.type,
    parent: page.parent ?? null,
    references: [...page.references].sort(),
  };
}

async function reviewContexts(input: {
  cwd: string;
  graph: CoverageGraph;
  entries: readonly ProposalBacklogEntry[];
  decisions: readonly PlanningDecision[];
  deps: CampaignProposalQueueDeps;
}): Promise<Map<string, ReviewContext>> {
  const slices = buildPlanningSlices({
    gaps: input.graph.report.gaps,
    edges: input.graph.edges,
    areas: input.graph.report.areas,
    map: input.graph.map,
  });
  const slicesById = new Map(slices.map((slice) => [slice.id, slice]));
  const sourceFiles = [...new Set(input.entries.flatMap((entry) => entry.sourceFiles))].sort();
  const sourceSnapshot = await input.deps.hashSourceFiles(input.cwd, sourceFiles);
  const sliceIds = [...new Set(input.entries.flatMap((entry) => entry.evidence?.sourceSliceIds ?? []))]
    .filter((id) => slicesById.has(id));
  const sliceSnapshots = new Map<string, string>();
  await Promise.all(
    sliceIds.map(async (sliceId) => {
      const slice = slicesById.get(sliceId);
      if (!slice) return;
      sliceSnapshots.set(sliceId, await input.deps.hashSlice(slice, input.cwd));
    }),
  );
  const liveGaps = new Set(input.graph.report.gaps.map((gap) => gap.path));
  const contexts = new Map<string, ReviewContext>();
  for (const entry of input.entries) {
    const sourceHashes = Object.fromEntries(
      [...new Set(entry.sourceFiles)].sort().map((path) => [path, sourceSnapshot[path]]),
    );
    const sliceEvidenceHashes: Record<string, string> = {};
    const localEvidenceHashes: Record<string, string> = {};
    for (const sliceId of entry.evidence?.sourceSliceIds ?? []) {
      const slice = slicesById.get(sliceId);
      sliceEvidenceHashes[sliceId] = sliceSnapshots.get(sliceId) ?? entry.sliceEvidenceHashes[sliceId] ?? "unavailable";
      localEvidenceHashes[sliceId] = slice
        ? proposalLocalEvidenceHash(slice)
        : entry.localEvidenceHashes[sliceId] ?? "unavailable";
    }
    const decision = activeDecisionFor(input.decisions, entry, input.graph.map);
    const liveTargetFiles = (entry.evidence?.targetFiles ?? []).filter((path) => liveGaps.has(path));
    const snapshot = {
      sourceHashes,
      sliceEvidenceHashes,
      localEvidenceHashes,
      parentEvidence: parentEvidence(input.graph, entry),
      liveTargetFiles,
      decisionEvidence: decisionEvidence(decision),
    };
    contexts.set(entry.id, {
      ...snapshot,
      reviewHash: proposalReviewHash(entry, snapshot),
      decision,
    });
  }
  return contexts;
}

function queueItem(entry: ProposalBacklogEntry, context: ReviewContext): CampaignProposalQueueItem | null {
  if (!CAMPAIGN_QUEUE_STATUSES.includes(entry.status as CampaignQueueStatus)) return null;
  const evidence: ProposalEvidence = entry.evidence ?? {
    sourceSliceIds: [],
    targetFiles: [],
    nearbyPageIds: [],
    areaIds: [],
    handoffs: [],
    evidenceHash: "",
    noveltyMatches: [],
  };
  return {
    id: entry.id,
    title: entry.title,
    type: entry.type,
    status: entry.status as CampaignQueueStatus,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    reviewHash: context.reviewHash,
    purpose: entry.purpose,
    topic: entry.topic,
    candidateReferences: [...entry.candidate_references],
    areaFiles: [...(entry.area_files ?? [])],
    targetFiles: [...evidence.targetFiles],
    sourceSliceIds: [...evidence.sourceSliceIds],
    evidence: {
      ...evidence,
      sourceSliceIds: [...evidence.sourceSliceIds],
      targetFiles: [...evidence.targetFiles],
      nearbyPageIds: [...evidence.nearbyPageIds],
      areaIds: [...evidence.areaIds],
      handoffs: [...evidence.handoffs],
      noveltyMatches: [...evidence.noveltyMatches],
    },
  };
}

function snapshotFromEntries(
  entries: readonly ProposalBacklogEntry[],
  contexts: ReadonlyMap<string, ReviewContext>,
  staleRequeued: number,
  demotedApprovals = 0,
): CampaignProposalQueueSnapshot {
  const items = entries
    .map((entry) => {
      const context = contexts.get(entry.id);
      return context ? queueItem(entry, context) : null;
    })
    .filter((item): item is CampaignProposalQueueItem => item !== null)
    .sort((a, b) => a.id.localeCompare(b.id));
  return {
    items,
    counts: {
      ready: items.filter((item) => item.status === "ready").length,
      approved: items.filter((item) => item.status === "approved").length,
      generating: items.filter((item) => item.status === "generating").length,
    },
    staleRequeued,
    demotedApprovals: demotedApprovals + staleRequeued,
  };
}

async function requireCampaign(
  input: { wikiDir: string; campaignId: string },
  allowStopped = false,
) {
  const campaign = await refreshCoverageCampaign(input.wikiDir);
  const allowed = campaign && campaign.id === input.campaignId &&
    (activeCampaignStatus(campaign.status) || (allowStopped && campaign.status === "stopped"));
  if (!allowed) {
    throw new CoverageCampaignProposalError("conflict", "Coverage campaign is no longer available for this operation.");
  }
  return campaign;
}
function persistReviewContext(
  entry: ProposalBacklogEntry,
  context: ReviewContext,
  now: string,
): void {
  entry.reviewHash = context.reviewHash;
  entry.sourceHashes = { ...context.sourceHashes };
  entry.sliceEvidenceHashes = { ...context.sliceEvidenceHashes };
  entry.localEvidenceHashes = { ...context.localEvidenceHashes };
  entry.updatedAt = now;
}

export type CampaignGenerationClaim = {
  claimedIds: string[];
  staleIds: string[];
};

/**
 * Claim exactly the reviewed campaign proposals that are about to cross into
 * generation. This is deliberately immediately before approveOutline/runBatch:
 * a queue snapshot is only advisory, while this full semantic CAS is the
 * generation safety boundary.
 */
export async function claimCampaignProposalGeneration(
  input: {
    cwd: string;
    wikiDir: string;
    campaignId: string;
    proposalIds: readonly string[];
    now?: string;
  },
  injected?: Partial<CampaignProposalQueueDeps>,
): Promise<CampaignGenerationClaim> {
  await requireCampaign(input);
  const requested = [...new Set(input.proposalIds)];
  if (requested.length === 0) {
    throw new CoverageCampaignProposalError("bad-request", "At least one campaign proposal is required.");
  }
  const deps = { ...defaultDeps, ...injected };
  const graph = await deps.buildCoverageGraph({ cwd: input.cwd, wikiDir: input.wikiDir });
  const decisions = await deps.loadDecisions(input.cwd);
  const initial = await deps.readBacklog(input.wikiDir);
  const contexts = await reviewContexts({ cwd: input.cwd, graph, entries: initial, decisions, deps });
  if (deps.beforeGenerationClaim) await deps.beforeGenerationClaim();
  const now = input.now ?? new Date().toISOString();
  const outcome = await mutateProposalBacklog(input.wikiDir, async (entries) => {
    // Recompute the complete live context from the freshly locked backlog. The
    // advisory snapshot above tells us what the reviewer saw; this second
    // digest is the actual pre-Agent CAS and catches semantic edits that kept
    // the old stored reviewHash.
    const latestGraph = await deps.buildCoverageGraph({ cwd: input.cwd, wikiDir: input.wikiDir });
    const latestDecisions = await deps.loadDecisions(input.cwd);
    const latestContexts = await reviewContexts({
      cwd: input.cwd,
      graph: latestGraph,
      entries,
      decisions: latestDecisions,
      deps,
    });
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    const missing: string[] = [];
    const invalid: string[] = [];
    const staleIds: string[] = [];
    const fresh: ProposalBacklogEntry[] = [];
    for (const id of requested) {
      const entry = byId.get(id);
      if (!entry) {
        missing.push(id);
        continue;
      }
      if (entry.status !== "approved") {
        invalid.push(id);
        continue;
      }
      const reviewed = contexts.get(id);
      const context = latestContexts.get(id);
      const recomputedHash = context ? proposalReviewHash(entry, context) : null;
      if (
        !reviewed ||
        !context ||
        context.decision ||
        !reviewed.reviewHash ||
        entry.reviewHash !== reviewed.reviewHash ||
        recomputedHash !== reviewed.reviewHash
      ) {
        if (context) persistReviewContext(entry, context, now);
        entry.status = "ready";
        staleIds.push(id);
        continue;
      }
      fresh.push(entry);
    }
    // Missing/ready/generating entries are a hard conflict. Still persist any
    // stale approvals discovered in the same atomic pass, but do not claim the
    // unrelated fresh entries when the caller selected an invalid row.
    const invalidIds = [...missing, ...invalid];
    const claimedIds = invalidIds.length === 0
      ? fresh.map((entry) => {
          entry.status = "generating";
          entry.updatedAt = now;
          return entry.id;
        })
      : [];
    return {
      entries,
      result: { claimedIds, staleIds, invalidIds },
    };
  });
  if (outcome.invalidIds.length > 0) {
    throw new CoverageCampaignProposalError(
      "conflict",
      `Campaign proposal${outcome.invalidIds.length === 1 ? " is" : "s are"} not currently approved.`,
      outcome.staleIds,
    );
  }
  if (outcome.claimedIds.length === 0) {
    throw new CoverageCampaignProposalError(
      "conflict",
      "No fresh approved campaign proposal remains for generation.",
      outcome.staleIds,
    );
  }
  return { claimedIds: outcome.claimedIds, staleIds: outcome.staleIds };
}

/** Restore a pre-spawn generation claim when approveOutline fails synchronously. */
export async function releaseCampaignProposalGeneration(input: {
  wikiDir: string;
  campaignId: string;
  proposalIds: readonly string[];
}): Promise<string[]> {
  const campaign = await refreshCoverageCampaign(input.wikiDir);
  if (!campaign || campaign.id !== input.campaignId) return [];
  const status = activeCampaignStatus(campaign.status) ? "approved" : "ready";
  return mutateProposalBacklog(input.wikiDir, async (entries) => {
    const wanted = new Set(input.proposalIds);
    const released: string[] = [];
    for (const entry of entries) {
      if (!wanted.has(entry.id) || entry.status !== "generating") continue;
      entry.status = status;
      entry.updatedAt = new Date().toISOString();
      released.push(entry.id);
    }
    return { entries, result: released };
  });
}
/** Revalidate approved entries and atomically requeue those with changed evidence. */
export async function refreshCampaignProposalQueue(
  input: {
    cwd: string;
    wikiDir: string;
    campaignId: string;
    now?: string;
    allowStopped?: boolean;
  },
  injected?: Partial<CampaignProposalQueueDeps>,
): Promise<CampaignProposalQueueSnapshot> {
  await requireCampaign(input, input.allowStopped === true);
  const deps = { ...defaultDeps, ...injected };
  const graph = await deps.buildCoverageGraph({ cwd: input.cwd, wikiDir: input.wikiDir });
  const decisions = await deps.loadDecisions(input.cwd);
  const snapshot = await deps.readBacklog(input.wikiDir);
  const contexts = await reviewContexts({ cwd: input.cwd, graph, entries: snapshot, decisions, deps });
  const staleIds: string[] = [];
  let demotedApprovals = 0;
  const now = input.now ?? new Date().toISOString();
  await requireCampaign(input, input.allowStopped === true);
  const entries = await mutateProposalBacklog(input.wikiDir, async (latest) => {
    for (const entry of latest) {
      const context = contexts.get(entry.id);
      if (!context) continue;
      const wasApproved = entry.status === "approved";
      if (context.decision && (entry.status === "ready" || entry.status === "approved")) {
        if (entry.status === "approved") demotedApprovals += 1;
        entry.status = context.decision.reason === "defer"
          ? "deferred"
          : context.decision.reason === "not-useful"
            ? "not-useful"
            : "covered";
        entry.reviewHash = context.reviewHash;
        entry.updatedAt = now;
        continue;
      }
      const staleApproved = wasApproved && (!entry.reviewHash || entry.reviewHash !== context.reviewHash);
      if (staleApproved) {
        entry.status = "ready";
        staleIds.push(entry.id);
      } else if (entry.status === "stale") {
        entry.status = "ready";
      }
      if (entry.status === "ready" || entry.status === "approved") {
        persistReviewContext(entry, context, now);
      }
    }
    return { entries: latest, result: latest };
  });
  await requireCampaign(input, input.allowStopped === true);
  return snapshotFromEntries(entries, contexts, staleIds.length, demotedApprovals);
}

/** Read the live queue without changing statuses. */
export async function inspectCampaignProposalQueue(
  input: { cwd: string; wikiDir: string },
  injected?: Partial<CampaignProposalQueueDeps>,
): Promise<CampaignProposalQueueSnapshot> {
  const deps = { ...defaultDeps, ...injected };
  const graph = await deps.buildCoverageGraph({ cwd: input.cwd, wikiDir: input.wikiDir });
  const decisions = await deps.loadDecisions(input.cwd);
  const entries = await deps.readBacklog(input.wikiDir);
  const contexts = await reviewContexts({ cwd: input.cwd, graph, entries, decisions, deps });
  return snapshotFromEntries(entries, contexts, 0);
}

async function currentEntryContext(input: {
  cwd: string;
  wikiDir: string;
  id: string;
  deps: CampaignProposalQueueDeps;
}): Promise<{ graph: CoverageGraph; decisions: PlanningDecision[]; entry: ProposalBacklogEntry; context: ReviewContext }> {
  const graph = await input.deps.buildCoverageGraph({ cwd: input.cwd, wikiDir: input.wikiDir });
  const decisions = await input.deps.loadDecisions(input.cwd);
  const entries = await input.deps.readBacklog(input.wikiDir);
  const entry = entries.find((candidate) => candidate.id === input.id);
  if (!entry) throw new CoverageCampaignProposalError("not-found", "Campaign proposal not found.");
  const contexts = await reviewContexts({ cwd: input.cwd, graph, entries: [entry], decisions, deps: input.deps });
  const context = contexts.get(entry.id);
  if (!context) throw new CoverageCampaignProposalError("internal", "Could not compute proposal evidence.");
  return { graph, decisions, entry, context };
}

async function rollbackApprovalAfterStop(input: {
  wikiDir: string;
  campaignId: string;
  proposalId: string;
  reviewHash: string;
}): Promise<void> {
  const campaign = await refreshCoverageCampaign(input.wikiDir);
  if (
    !campaign ||
    campaign.id !== input.campaignId ||
    campaign.status === "running" ||
    campaign.status === "waiting-review"
  ) return;
  await mutateProposalBacklog(input.wikiDir, async (entries) => {
    const entry = entries.find((candidate) => candidate.id === input.proposalId);
    if (entry?.status === "approved" && entry.reviewHash === input.reviewHash) {
      entry.status = "ready";
      entry.updatedAt = new Date().toISOString();
    }
    return { entries, result: entries };
  });
}
export async function approveCampaignProposal(input: {
  cwd: string;
  wikiDir: string;
  campaignId: string;
  proposalId: string;
  reviewHash: string;
}, injected?: Partial<CampaignProposalQueueDeps>): Promise<CampaignProposalQueueItem> {
  await requireCampaign(input);
  const deps = { ...defaultDeps, ...injected };
  const current = await currentEntryContext({ ...input, id: input.proposalId, deps });
  if (current.context.reviewHash !== input.reviewHash) {
    throw new CoverageCampaignProposalError("conflict", "Proposal evidence changed. Review it again before approving.");
  }
  if (current.context.decision) {
    throw new CoverageCampaignProposalError("conflict", "This proposal already has an active Planning decision.");
  }
  // Recheck after the live evidence read and immediately before the CAS. A
  // Stop that wins during hashing must not turn a stopped campaign into an
  // approved queue entry.
  await requireCampaign(input);
  let approved: CampaignProposalQueueItem | null = null;
  await mutateProposalBacklog(input.wikiDir, async (entries) => {
    const entry = entries.find((candidate) => candidate.id === input.proposalId);
    if (!entry) throw new CoverageCampaignProposalError("not-found", "Campaign proposal not found.");
    if (entry.status !== "ready") {
      if (entry.status === "approved" && entry.reviewHash === input.reviewHash) {
        approved = queueItem(entry, current.context);
        return { entries, result: entries };
      }
      throw new CoverageCampaignProposalError("conflict", "Proposal is no longer ready for approval.");
    }
    if (entry.reviewHash && entry.reviewHash !== input.reviewHash) {
      throw new CoverageCampaignProposalError("conflict", "Proposal evidence changed. Review it again before approving.");
    }
    entry.status = "approved";
    entry.reviewHash = input.reviewHash;
    entry.updatedAt = new Date().toISOString();
    approved = queueItem(entry, current.context);
    return { entries, result: entries };
  });
  if (!approved) throw new CoverageCampaignProposalError("internal", "Could not approve campaign proposal.");
  try {
    await requireCampaign(input);
  } catch (error) {
    await rollbackApprovalAfterStop(input);
    if (error instanceof CoverageCampaignProposalError) throw error;
    throw new CoverageCampaignProposalError("conflict", "Coverage campaign is no longer active.");
  }
  return approved;
}

export async function declineCampaignProposal(input: {
  cwd: string;
  wikiDir: string;
  campaignId: string;
  proposalId: string;
  reviewHash: string;
  reason: PlanningDecisionReason;
  matchedPageId?: string;
}, injected?: Partial<CampaignProposalQueueDeps>): Promise<CampaignProposalQueueItem | null> {
  await requireCampaign(input);
  const deps = { ...defaultDeps, ...injected };
  const current = await currentEntryContext({ ...input, id: input.proposalId, deps });
  if (current.context.reviewHash !== input.reviewHash) {
    throw new CoverageCampaignProposalError("conflict", "Proposal evidence changed. Review it again before declining.");
  }
  if (input.reason === "duplicate") {
    if (!input.matchedPageId || !current.graph.map.pages.some((page) => page.id === input.matchedPageId)) {
      throw new CoverageCampaignProposalError("bad-request", "Already covered requires an existing Page.");
    }
  }
  const decision = makePlanningDecision({
    proposal: current.entry,
    reason: input.reason,
    matchedPageId: input.matchedPageId,
  });
  await requireCampaign(input);
  let declined: CampaignProposalQueueItem | null = null;
  await mutateProposalBacklog(input.wikiDir, async (entries) => {
    const entry = entries.find((candidate) => candidate.id === input.proposalId);
    if (!entry) throw new CoverageCampaignProposalError("not-found", "Campaign proposal not found.");
    if (entry.status !== "ready") {
      throw new CoverageCampaignProposalError("conflict", "Proposal is no longer ready for decline.");
    }
    if (entry.reviewHash && entry.reviewHash !== input.reviewHash) {
      throw new CoverageCampaignProposalError("conflict", "Proposal evidence changed. Review it again before declining.");
    }
    try {
      await deps.saveDecision(input.cwd, decision);
    } catch (error) {
      throw new CoverageCampaignProposalError(
        "internal",
        `Could not save the decision: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    entry.status = input.reason === "duplicate" ? "covered" : input.reason === "defer" ? "deferred" : "not-useful";
    entry.reviewHash = input.reviewHash;
    entry.updatedAt = new Date().toISOString();
    declined = null;
    return { entries, result: entries };
  });
  const state = getState(input.cwd);
  patchState(input.cwd, {
    planningDecisions: [
      ...state.planningDecisions.filter((item) => item.key !== decision.key),
      decision,
    ],
  });
  try {
    await requireCampaign(input);
  } catch (error) {
    if (error instanceof CoverageCampaignProposalError) throw error;
    throw new CoverageCampaignProposalError("conflict", "Coverage campaign is no longer active.");
  }
  return declined;
}

/** Stop rollback: reviewed or in-flight queue entries are available for a new review. */
export async function requeueCampaignEntriesOnStop(
  wikiDir: string,
  expectedCampaignId?: string,
): Promise<string[]> {
  if (expectedCampaignId) {
    const campaign = await refreshCoverageCampaign(wikiDir);
    if (!campaign || campaign.id !== expectedCampaignId) return [];
  }
  return mutateProposalBacklog(wikiDir, async (entries) => {
    const ids: string[] = [];
    for (const entry of entries) {
      if (entry.status !== "approved" && entry.status !== "generating") continue;
      entry.status = "ready";
      entry.updatedAt = new Date().toISOString();
      ids.push(entry.id);
    }
    return { entries, result: ids };
  });
}