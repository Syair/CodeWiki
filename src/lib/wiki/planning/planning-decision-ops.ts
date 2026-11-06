/**
 * Write-first operations for durable personal Planning decisions, answered in
 * the Planning result vocabulary and re-exported by `planning-ops`, the one
 * module Planning's adapters import.
 */

import { z } from "zod";
import {
  clearPlanningDecisions,
  removePlanningDecision,
  savePlanningDecision,
} from "./planning-decision-store";
import { getState, patchState, removeDraftPage } from "./outline-state";
import { fail, ok, type PlanningResult } from "./planning-result";
import { makePlanningDecision } from "./planning-decisions";
import { PLANNING_DECISION_REASONS, type PlanningDecisionReason } from "./planning-contract";
import { buildRoutingMap, type RoutingMap } from "@/lib/wiki/store/routing-map";

/**
 * A remembered Planning decision as a transport asks for it: hide a proposal,
 * restore one, or clear them all. Declared once here, so the route validates
 * and the browser client sends the same shape.
 */
export const PlanningDecisionActionSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("hide"),
    pageId: z.string().min(1),
    reason: z.enum(PLANNING_DECISION_REASONS),
    matchedPageId: z.string().min(1).optional(),
  }),
  z.object({ op: z.literal("restore"), key: z.string().min(1) }),
  z.object({ op: z.literal("clear") }),
]);
export type PlanningDecisionAction = z.input<typeof PlanningDecisionActionSchema>;

const reason = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function mapForDecision(cwd: string): RoutingMap {
  const prepared = getState(cwd).preparedRun;
  return prepared && prepared.kind !== "bootstrap" ? prepared.map : buildRoutingMap([]);
}

export async function hidePlanningProposal(input: {
  cwd: string;
  pageId: string;
  reason: PlanningDecisionReason;
  matchedPageId?: string;
}): Promise<PlanningResult> {
  const state = getState(input.cwd);
  if (state.phase !== "review") {
    return fail("conflict", `Cannot record a decision in phase "${state.phase}".`);
  }
  const proposal = state.draftPages.find((page) => page.id === input.pageId);
  if (!proposal) {
    return fail("not-found", "Proposal not found.");
  }
  const map = mapForDecision(input.cwd);
  if (input.reason === "duplicate") {
    if (!input.matchedPageId) {
      return fail("bad-request", "Already covered requires an existing Page.");
    }
    if (!map.pages.some((page) => page.id === input.matchedPageId)) {
      return fail("bad-request", "The matched existing Page no longer exists.");
    }
  }
  const decision = makePlanningDecision({
    proposal,
    reason: input.reason,
    matchedPageId: input.matchedPageId,
  });
  try {
    // Persist before hiding: a failed store write must leave review unchanged.
    await savePlanningDecision(input.cwd, decision);
  } catch (error) {
    return fail("internal", `Could not save the decision: ${reason(error)}`);
  }
  removeDraftPage(input.cwd, input.pageId);
  // Read the decision lists *after* the store write, never from the value
  // captured before it: a concurrent hide can land its own decision while this
  // one awaits, and rebuilding from a pre-await copy would drop it. Today
  // `getState` hands back the live state object, so the pre-await binding
  // happens to stay current — this re-read is what makes that a property of
  // this function rather than of `getState`'s aliasing.
  const settled = getState(input.cwd);
  patchState(input.cwd, {
    planningDecisions: [
      ...settled.planningDecisions.filter((item) => item.key !== decision.key),
      decision,
    ],
    hiddenDraftPages: { ...settled.hiddenDraftPages, [decision.key]: proposal },
  });
  return ok(input.cwd);
}

export async function restorePlanningDecision(input: {
  cwd: string;
  key: string;
}): Promise<PlanningResult> {
  try {
    await removePlanningDecision(input.cwd, input.key);
  } catch (error) {
    return fail("internal", `Could not restore the decision: ${reason(error)}`);
  }
  const state = getState(input.cwd);
  const restored = state.hiddenDraftPages[input.key];
  const hiddenDraftPages = { ...state.hiddenDraftPages };
  delete hiddenDraftPages[input.key];
  patchState(input.cwd, {
    planningDecisions: getState(input.cwd).planningDecisions.filter(
      (decision) => decision.key !== input.key,
    ),
    hiddenDraftPages,
    ...(restored && !state.draftPages.some((page) => page.id === restored.id)
      ? { draftPages: [...state.draftPages, restored] }
      : {}),
  });
  return ok(input.cwd);
}

export async function clearAllPlanningDecisions(input: {
  cwd: string;
}): Promise<PlanningResult> {
  try {
    await clearPlanningDecisions(input.cwd);
  } catch (error) {
    return fail("internal", `Could not clear decisions: ${reason(error)}`);
  }
  const state = getState(input.cwd);
  const restored = Object.values(state.hiddenDraftPages).filter(
    (page) => !state.draftPages.some((draft) => draft.id === page.id),
  );
  patchState(input.cwd, {
    planningDecisions: [],
    hiddenDraftPages: {},
    draftPages: [...state.draftPages, ...restored],
  });
  return ok(input.cwd);
}
