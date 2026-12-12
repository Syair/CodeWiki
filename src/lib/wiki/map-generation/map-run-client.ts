/**
 * Browser transport for the Feature map generation run
 * (`/api/feature-map/generate`) and for the reviewer's decision on the
 * proposal it rests on.
 */

import { agentSelectionBody } from "@/lib/agents/agents-client";
import type { AgentSelection } from "@/lib/agents/preferences";
import { postJson, type ActionResult } from "@/lib/http/action-result";
import { createRunClient } from "@/lib/runs/run-client";
import type { UnknownReview } from "@/lib/wiki/feature-map/unknowns";
import type { MapRunSnapshot } from "./map-run";
import type { MapRunTrigger } from "./prompt";
import type { MapReviewChoices } from "./review-choices";

export type MapRunStart = { selection: AgentSelection; trigger: MapRunTrigger };

export const mapRunClient = createRunClient<MapRunSnapshot, MapRunStart>(
  "/api/feature-map/generate",
  ({ selection, trigger }) => ({ ...agentSelectionBody(selection), trigger }),
);

/** What an approved proposal wrote. */
export type MapApproval = {
  revision: string;
  changed: boolean;
  features: number;
  added: number;
  captured: number;
  /** Hand-overs to other members' Features the approval stored in their Workspace. */
  handOversStored: number;
  /** Why the Workspace did not store them after the map was written; absent when it did. */
  handOverProblem?: string;
};

const DECISION = "/api/feature-map/generate/decision";

export function saveUnknownReviews(revision: string, reviews: readonly UnknownReview[]) {
  return postJson<{ revision: string }>("/api/feature-map/unknowns", { revision, reviews }, { cache: "no-store" });
}

/**
 * Write the proposal of run `runId`, without the items of its diff the
 * reviewer declined. `revision` is the map revision the reviewer was shown.
 */
export function approveMapProposal(
  runId: string,
  revision: string,
  { excluded, unknownReviews = [], reviewedSimilar }: MapReviewChoices,
): Promise<ActionResult<MapApproval>> {
  return postJson<MapApproval>(DECISION, {
    decision: "approve", runId, revision, excluded, ...(unknownReviews.length && { unknownReviews }),
    ...(reviewedSimilar && { reviewedSimilar }),
  }, { cache: "no-store" });
}

/** Drop the proposal of run `runId`. The map is as it was. */
export function discardMapProposal(runId: string): Promise<ActionResult<{ discarded: boolean }>> {
  return postJson<{ discarded: boolean }>(DECISION, { decision: "discard", runId }, { cache: "no-store" });
}
