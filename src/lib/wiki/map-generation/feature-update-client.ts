/**
 * Browser transport for the Feature update run (`/api/feature-map/update`)
 * and for the reviewer's decision on what it proposes.
 */

import { agentSelectionBody } from "@/lib/agents/agents-client";
import type { AgentSelection } from "@/lib/agents/preferences";
import { postJson, type ActionResult } from "@/lib/http/action-result";
import { createRunClient } from "@/lib/runs/run-client";
import type { FeatureUpdateSnapshot } from "./feature-update";

export type FeatureUpdateStart = { selection: AgentSelection; featureId: string };

export const featureUpdateClient = createRunClient<FeatureUpdateSnapshot, FeatureUpdateStart>(
  "/api/feature-map/update",
  ({ selection, featureId }) => ({ ...agentSelectionBody(selection), featureId }),
);

const DECISION = "/api/feature-map/update/decision";

/** Write the update of run `runId`. `revision` is the map revision the review was shown against. */
export function approveFeatureUpdate(runId: string, revision: string): Promise<ActionResult<{ revision: string }>> {
  return postJson<{ revision: string }>(DECISION, { decision: "approve", runId, revision }, { cache: "no-store" });
}

/** Drop the proposal of run `runId`. The map is as it was. */
export function discardFeatureUpdate(runId: string): Promise<ActionResult<{ discarded: boolean }>> {
  return postJson<{ discarded: boolean }>(DECISION, { decision: "discard", runId }, { cache: "no-store" });
}
