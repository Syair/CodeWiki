/** Write-first operations for durable personal Planning decisions. */

import {
  clearPlanningDecisions,
  removePlanningDecision,
  savePlanningDecision,
} from "@/lib/projects/registry";
import {
  getState,
  patchState,
  publicSnapshot,
  removeDraftPage,
  type OutlineStateSnapshot,
} from "./outline-state";
import { makePlanningDecision } from "./planning-decisions";
import { type PlanningDecisionReason } from "./planning-contract";
import { buildRoutingMap, type RoutingMap } from "./routing-map";

type DecisionResult =
  | { ok: true; snapshot: OutlineStateSnapshot }
  | {
      ok: false;
      error: { code: "bad-request" | "not-found" | "conflict" | "internal"; message: string };
    };

/** Redaction lives in `outline-state`; this is only the local name for it. */
const snapshot = publicSnapshot;

function mapForDecision(cwd: string): RoutingMap {
  const prepared = getState(cwd).preparedRun;
  return prepared && prepared.kind !== "bootstrap" ? prepared.map : buildRoutingMap([]);
}

export async function hidePlanningProposal(input: {
  cwd: string;
  pageId: string;
  reason: PlanningDecisionReason;
  matchedPageId?: string;
}): Promise<DecisionResult> {
  const state = getState(input.cwd);
  if (state.phase !== "review") {
    return {
      ok: false,
      error: { code: "conflict", message: `Cannot record a decision in phase "${state.phase}".` },
    };
  }
  const proposal = state.draftPages.find((page) => page.id === input.pageId);
  if (!proposal) {
    return { ok: false, error: { code: "not-found", message: "Proposal not found." } };
  }
  const map = mapForDecision(input.cwd);
  if (input.reason === "duplicate") {
    if (!input.matchedPageId) {
      return {
        ok: false,
        error: { code: "bad-request", message: "Already covered requires an existing Page." },
      };
    }
    if (!map.pages.some((page) => page.id === input.matchedPageId)) {
      return {
        ok: false,
        error: { code: "bad-request", message: "The matched existing Page no longer exists." },
      };
    }
  }
  const decision = makePlanningDecision({
    proposal,
    reason: input.reason,
    matchedPageId: input.matchedPageId,
  });
  try {
    // Persist before hiding: a failed registry write must leave review unchanged.
    await savePlanningDecision(input.cwd, decision);
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "internal",
        message: `Could not save the decision: ${error instanceof Error ? error.message : String(error)}`,
      },
    };
  }
  removeDraftPage(input.cwd, input.pageId);
  // Read the decision lists *after* the registry write, never from the value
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
  return { ok: true, snapshot: snapshot(input.cwd) };
}

export async function restorePlanningDecision(input: {
  cwd: string;
  key: string;
}): Promise<DecisionResult> {
  try {
    await removePlanningDecision(input.cwd, input.key);
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "internal",
        message: `Could not restore the decision: ${error instanceof Error ? error.message : String(error)}`,
      },
    };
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
  return { ok: true, snapshot: snapshot(input.cwd) };
}

export async function clearAllPlanningDecisions(input: {
  cwd: string;
}): Promise<DecisionResult> {
  try {
    await clearPlanningDecisions(input.cwd);
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "internal",
        message: `Could not clear decisions: ${error instanceof Error ? error.message : String(error)}`,
      },
    };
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
  return { ok: true, snapshot: snapshot(input.cwd) };
}
