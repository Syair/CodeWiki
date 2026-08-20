import type { ProposalBacklogEntry } from "./proposal-backlog";

export const PLANNING_BATCH_PRESETS = [8, 16, 24] as const;
export type PlanningBatchPreset = (typeof PLANNING_BATCH_PRESETS)[number];

export type PlanningQueueSummary = {
  readyProposals: number;
  staleProposals: number;
  staleSlices: number;
  updatingSlices: number;
  areasRepresented: number;
  targetGapsRepresented: number;
  remainingLiveGaps: number;
  exhaustedSlices: number;
};

function inScope(entry: ProposalBacklogEntry, eligible: Set<string>): boolean {
  return Boolean(entry.evidence?.sourceSliceIds.some((sliceId) => eligible.has(sliceId)));
}

export function summarizePlanningQueue(input: {
  entries: readonly ProposalBacklogEntry[];
  eligibleSliceIds: readonly string[];
  liveGapFiles: readonly string[];
  updatingSliceIds?: readonly string[];
  /** Exhausted entries already refreshed against current evidence. */
  exhaustedSliceIds?: readonly string[];
}): PlanningQueueSummary {
  const eligible = new Set(input.eligibleSliceIds);
  const gaps = new Set(input.liveGapFiles);
  const relevant = input.entries.filter((entry) => inScope(entry, eligible));
  const ready = relevant.filter((entry) => entry.status === "ready");
  const stale = relevant.filter((entry) => entry.status === "stale");
  const staleSlices = new Set(stale.flatMap((entry) => entry.evidence?.sourceSliceIds ?? []));
  const areas = new Set(ready.flatMap((entry) => entry.evidence?.areaIds ?? []));
  const targets = new Set(
    ready.flatMap((entry) => entry.evidence?.targetFiles ?? []).filter((path) => gaps.has(path)),
  );
  const updating = new Set(
    (input.updatingSliceIds ?? []).filter((sliceId) => eligible.has(sliceId)),
  );
  const staleNotUpdating = [...staleSlices].filter((sliceId) => !updating.has(sliceId));
  const exhausted = new Set(
    (input.exhaustedSliceIds ?? []).filter((sliceId) => eligible.has(sliceId)),
  );
  return {
    readyProposals: ready.length,
    staleProposals: stale.length,
    staleSlices: staleNotUpdating.length,
    updatingSlices: updating.size,
    areasRepresented: areas.size,
    targetGapsRepresented: targets.size,
    remainingLiveGaps: gaps.size,
    exhaustedSlices: exhausted.size,
  };
}
