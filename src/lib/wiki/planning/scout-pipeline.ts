import type { DecisionSettings } from "@/lib/decisions/settings";
/**
 * The one scout pipeline spine (COD-169, ADR-0036).
 *
 * Two lanes scout: the foreground Coverage batch, and the speculative
 * scout-ahead lane that runs beside generation. What happens *before* the merge
 * genuinely differs — the foreground lane reports per-slice progress into the
 * run state, the speculative lane waits for generation and then revalidates its
 * provisional results against live Coverage — but everything after it is one
 * sequence: validate the results against the slices they came from, merge,
 * fold the Handoffs into the cross-batch frontier, persist the surviving
 * proposals to the durable backlog.
 *
 * That tail was written twice, and the copies had drifted in ways no comment
 * recorded — each difference an *omitted argument* rather than a decision:
 *
 *   - The speculative lane called `mergeScoutProposals` without `slices`, which
 *     turns off the check that a candidate may only cite files inside its own
 *     Planning slice. Its proposals were merged on weaker evidence than the
 *     foreground lane's, silently.
 *   - It never folded its Handoffs. A speculative scout could pay for the Agent
 *     call that discovers a cross-slice join, keep the proposal, and throw the
 *     join away — so the frontier only ever learned from foreground batches.
 *   - It persisted without `forcedParent`, so an Area-scoped speculative
 *     proposal lost its Area jurisdiction and the very next backlog refresh
 *     marked it `stale` for a forced-Parent mismatch it could never satisfy.
 *
 * ### Speculative Handoffs: the policy
 *
 * ADR-0036 makes scout output *provisional evidence*, and discards results that
 * are "missing, changed, overlapping, or failed". A revalidated result is none
 * of those: its slice still exists and its evidence hash still matches live
 * source, which is a stronger claim than a foreground result makes, since the
 * foreground lane folds Handoffs from the slices it selected moments earlier
 * without rechecking them. So **both lanes fold, and speculative Handoffs are
 * folded from the revalidated set only** — the same set whose proposals reach
 * the backlog. Dropping them would discard evidence the project already paid
 * for and has re-confirmed.
 */

import type { Agent } from "@/lib/agents/agent";
import { updateFrontierAfterScouts } from "./frontier-update";
import type { BatchRunId } from "./handoff-frontier";
import { mergeScoutProposals, type EvidenceProposedPage } from "./merge-run";
import { persistMergedProposals } from "./proposal-backlog";
import type { PlanningDecision } from "./planning-decisions";
import type { PlanningSlice } from "./planning-slices";
import type { RoutingMap } from "@/lib/wiki/page/routing-map";
import type { ScoutResult } from "./scout-run";
import { draftFromProposed, type DraftPage } from "./outline-state";

/** Which lane asked. The only difference the spine itself observes. */
export type ScoutLane = "foreground" | "speculative";

export type ScoutPipelineDeps = {
  merge: typeof mergeScoutProposals;
  foldHandoffs: typeof updateFrontierAfterScouts;
  persist: typeof persistMergedProposals;
};

const defaultDeps: ScoutPipelineDeps = {
  merge: mergeScoutProposals,
  foldHandoffs: updateFrontierAfterScouts,
  persist: persistMergedProposals,
};

export type FoldScoutsInput = {
  decisionSettings?: DecisionSettings;
  lane: ScoutLane;
  cwd: string;
  wikiDir: string;
  agent: Agent;
  /**
   * The slices these results were scouted from. Required, not optional: it is
   * what bounds every candidate's citations to its own slice, and a lane that
   * omitted it was merging on weaker evidence than it looked like.
   */
  slices: readonly PlanningSlice[];
  scouts: readonly ScoutResult[];
  /** Live Routing map, for duplicate detection and existing titles. */
  map: RoutingMap;
  planningBrief: string;
  activeDecisions: readonly PlanningDecision[];
  pageBudget: number;
  /**
   * The Area whose jurisdiction these proposals fall under, or null for a
   * repository-wide batch. Carried into the backlog so a later refresh can tell
   * a forced-Parent change from a mismatch.
   */
  forcedParent: string | null;
  /** The batch identity preparation minted, so both halves stamp one run. */
  runId?: BatchRunId;
  signal?: AbortSignal;
  onValidationRetry?: () => void;
  /**
   * Fired once the merge has produced proposals and before anything is written.
   * The seam the foreground lane needs to move its progress bar from "merging"
   * to "saving" without owning the sequence that follows.
   */
  onMerged?: (proposals: readonly EvidenceProposedPage[]) => void;
};

export type FoldScoutsResult =
  | { ok: false; error: string }
  | {
      ok: true;
      /** Backlog-backed drafts, or in-memory ones if the backlog write failed. */
      drafts: DraftPage[];
      proposals: EvidenceProposedPage[];
      hiddenByDecisions: number;
      /** Candidates that did not survive the merge into a proposal. */
      discarded: number;
    };

/**
 * Merge scout results, fold their Handoffs, and persist the proposals.
 *
 * The sequence is load-bearing. The frontier fold runs *before* the backlog
 * write and is best-effort in both lanes: a frontier failure costs the next
 * batch some continuity, while failing here would cost this batch every
 * proposal it just paid an Agent to produce.
 */
export async function foldScoutResults(
  input: FoldScoutsInput,
  deps: ScoutPipelineDeps = defaultDeps,
): Promise<FoldScoutsResult> {
  const candidates = input.scouts.reduce(
    (count, scout) => count + scout.candidates.length,
    0,
  );

  const merged = await deps.merge({
    scouts: input.scouts,
    slices: input.slices,
    existingTitles: input.map.pages.map((page) => page.title),
    existingMap: input.map,
    planningBrief: input.planningBrief,
    activeDecisions: input.activeDecisions,
    agent: input.agent,
    pageBudget: input.pageBudget,
    cwd: input.cwd,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.onValidationRetry ? { onValidationRetry: input.onValidationRetry } : {}),
  });
  if (!merged.ok) return { ok: false, error: merged.error };
  input.onMerged?.(merged.pages);

  try {
    await deps.foldHandoffs({
      decisionSettings: input.decisionSettings,
      wikiDir: input.wikiDir,
      cwd: input.cwd,
      ...(input.runId ? { runId: input.runId } : {}),
      scouts: input.scouts,
      slices: input.slices,
      agent: input.agent,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } catch (error) {
    console.error(
      `[scout-pipeline] ${input.lane}: failed to update the Handoff frontier:`,
      error,
    );
  }

  let drafts: DraftPage[];
  try {
    drafts =
      merged.pages.length > 0
        ? await deps.persist({
            cwd: input.cwd,
            wikiDir: input.wikiDir,
            proposals: merged.pages,
            scouts: input.scouts,
            slices: input.slices,
            forcedParent: input.forcedParent,
          })
        : [];
  } catch (error) {
    // The durable backlog is an optimization over the run's own state, so a
    // failed write degrades to in-memory drafts rather than losing the batch.
    console.error(
      `[scout-pipeline] ${input.lane}: failed to persist proposal backlog:`,
      error,
    );
    drafts = merged.pages.map((page) => draftFromProposed(page));
  }

  return {
    ok: true,
    drafts,
    proposals: merged.pages,
    hiddenByDecisions: merged.hiddenByDecisions,
    discarded: Math.max(0, candidates - merged.pages.length),
  };
}
