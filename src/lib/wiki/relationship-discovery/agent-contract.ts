import { createHmac } from "node:crypto";
import { z } from "zod";

export const DISCOVERY_AGENT_ROUTE = "/api/workspaces/relationship-discovery/agent";
export const DiscoveryStartInput = z.strictObject({ agentId: z.enum(["claude", "codex", "deepseek"]) });
export const DiscoveryReadInput = z.strictObject({ runId: z.string().min(1).max(180) });
const workspaceId = z.string().min(1).max(512);
const target = { workspaceId, scope: z.string().regex(/^[a-f0-9]{64}$/) };

export const DiscoveryAgentRequest = z.discriminatedUnion("action", [
  DiscoveryStartInput.extend({ action: z.literal("start"), ...target }),
  DiscoveryReadInput.extend({ action: z.literal("read"), ...target }),
]);

/** Check the process on an advertised port before sending its local credential.
 * An old build or a new listener on a stale port must never get a start request. */
export function discoveryProof(token: string, challenge: string): string {
  return createHmac("sha256", token).update("workspace-discovery/v1/" + challenge).digest("hex");
}

const count = z.number().int().nonnegative();
const label = z.string();
const end = z.object({
  projectId: label, featureId: label, memberName: label, featureName: label, goal: label, boundary: label,
});
const site = z.object({ path: label, line: count, attribution: label, symbol: label.optional() });
const evidence = z.object({
  id: label, method: label.nullable(), requestPath: label, routePath: label, caller: site, route: site,
  preferred: z.boolean(), routeMatch: label, ownership: label, ownershipReason: label, routingComplete: z.boolean(),
  alternativeRoutes: count, competingRoutes: z.array(z.object({
    projectId: label, path: label, method: label.nullable(), routeMatch: label, preferred: z.boolean(),
  })),
});
const row = z.object({
  candidateId: label, verb: z.literal("calls"), from: end, to: end, decision: label,
  evidence: z.array(evidence), omittedSamples: count, evidenceIds: z.array(label),
  justification: label.nullable(), reason: label.nullable(), committable: z.boolean(), ownershipConfirmed: z.boolean(),
});

/** Allow-list the public review fields. Keep source previews, checkout paths,
 * the sealed dependencies and the internal scope out of both Agent transports. */
export const DiscoveryAgentRun = z.object({
  id: DiscoveryReadInput.shape.runId,
  workspaceId,
  phase: z.enum(["running", "cancelling", "complete", "cancelled", "error"]),
  step: z.enum(["scanning", "preparing", "evaluating", "finished"]),
  agent: z.object({ id: label, model: label.nullable(), effort: label.nullable() }),
  error: label.optional(),
  usage: z.object({
    calls: count, requests: count, estimatedInputTokens: count, providerInputTokens: count, providerOutputTokens: count,
  }),
  diagnostics: z.object({
    mode: z.enum(["native", "pack-only"]), discovered: count, lowerBound: z.boolean(),
    duplicateApproved: count, duplicateUnverified: count, evaluated: count, validated: count, unjudged: count,
    deferredByTokens: count, deferredByRows: count, deferredByCalls: count, remainingUnattempted: count,
    samplesOmitted: count, unresolvedOwnership: count, unresolvedRequests: count, unmatchedRequests: count,
    pairsDeferred: count, routeComparisons: count, incompleteRouteShapes: count, incompleteRouteRequests: count,
    gaps: z.array(z.object({ kind: label, member: label.optional(), path: label.optional(), line: count.optional() })),
    gapsOmitted: count, budgetStop: label.nullable(),
  }),
  proposal: z.object({ rows: z.array(row), workspaceRevision: label }).nullable(),
});
export const DiscoveryAgentResult = z.object({ run: DiscoveryAgentRun, reviewUrl: label });
export type DiscoveryAgentResult = z.infer<typeof DiscoveryAgentResult>;
