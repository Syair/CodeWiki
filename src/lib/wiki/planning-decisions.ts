/** Pure matching and expiry rules for personal Planning decision memory. */

import { createHash } from "node:crypto";
import type { PageType } from "./schema";
import type { ProposalEvidence } from "./proposal-evidence";
import type { RoutingMap } from "./routing-map";

export type PlanningDecisionReason = "duplicate" | "defer" | "not-useful";

export type PlanningDecision = {
  key: string;
  title: string;
  type: PageType;
  reason: PlanningDecisionReason;
  matchedPageId?: string;
  evidenceHash: string;
  createdAt: string;
};

export type DecisionProposal = {
  title: string;
  type: PageType;
  evidence?: ProposalEvidence;
};

function normalizeTitle(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function planningDecisionKey(proposal: DecisionProposal): string {
  const payload = JSON.stringify({
    title: normalizeTitle(proposal.title),
    type: proposal.type,
    areas: [...(proposal.evidence?.areaIds ?? [])].sort(),
    targets: [...(proposal.evidence?.targetFiles ?? [])].sort(),
  });
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

export function decisionIsActive(
  decision: PlanningDecision,
  proposal: DecisionProposal,
  map: RoutingMap,
): boolean {
  if (decision.key !== planningDecisionKey(proposal)) return false;
  if (decision.reason === "not-useful") return true;
  if (decision.reason === "duplicate") {
    return Boolean(
      decision.matchedPageId && map.pages.some((page) => page.id === decision.matchedPageId),
    );
  }
  return Boolean(proposal.evidence && decision.evidenceHash === proposal.evidence.evidenceHash);
}

export function activeDecisionFor(
  decisions: readonly PlanningDecision[],
  proposal: DecisionProposal,
  map: RoutingMap,
): PlanningDecision | null {
  return decisions.find((decision) => decisionIsActive(decision, proposal, map)) ?? null;
}

export function prunePlanningDecisions(
  decisions: readonly PlanningDecision[],
  map: RoutingMap,
): PlanningDecision[] {
  return decisions.filter(
    (decision) =>
      decision.reason !== "duplicate" ||
      Boolean(decision.matchedPageId && map.pages.some((page) => page.id === decision.matchedPageId)),
  );
}

export function makePlanningDecision(input: {
  proposal: DecisionProposal;
  reason: PlanningDecisionReason;
  matchedPageId?: string;
  createdAt?: string;
}): PlanningDecision {
  return {
    key: planningDecisionKey(input.proposal),
    title: input.proposal.title,
    type: input.proposal.type,
    reason: input.reason,
    ...(input.matchedPageId ? { matchedPageId: input.matchedPageId } : {}),
    evidenceHash: input.proposal.evidence?.evidenceHash ?? "",
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
}
