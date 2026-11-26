/**
 * The map verdict's shapes and the pure rules over them, apart from the
 * judging in `map-verdict.ts`: the Feature map's reader views are Client
 * Components and roll counts up from these, and the judge reaches the symbol
 * parser, which must stay out of the browser bundle.
 */

import type { FeatureId } from "@/lib/wiki/feature-map/id";
import type { ReferenceAnchor } from "@/lib/wiki/page/schema";
import { REF_STATUS_SEVERITY, type NotCompared, type RefStatus } from "./classify";

/** What one piece of Map evidence reads now: a Drift status, or no capture to compare. */
export type MapEvidenceStatus = RefStatus | "uncaptured";

export type MapEvidenceVerdict = {
  reference: ReferenceAnchor;
  status: MapEvidenceStatus;
  reason: string;
  /** Set only when the capture was not compared, because this checkout cannot judge it. */
  notCompared?: NotCompared;
};

/**
 * One Feature's verdict: the worst of its evidence, where an uncaptured
 * entry counts as Unknown. `uncaptured` only when no entry holds a capture.
 */
export type FeatureEvidenceVerdict = {
  state: MapEvidenceStatus;
  evidence: MapEvidenceVerdict[];
};

/** Every Feature's verdict, by Feature id. */
export type MapVerdicts = Record<FeatureId, FeatureEvidenceVerdict>;

/** How many Features of a group read each state. */
export type MapVerdictCounts = Record<MapEvidenceStatus, number>;

/** A Feature's state from its evidence: the worst, an uncaptured entry counting as Unknown. */
export function featureEvidenceState(evidence: readonly { status: MapEvidenceStatus }[]): MapEvidenceStatus {
  if (evidence.every((entry) => entry.status === "uncaptured")) return "uncaptured";
  return evidence.reduce<RefStatus>((worst, { status }) => {
    const counted: RefStatus = status === "uncaptured" ? "unknown" : status;
    return REF_STATUS_SEVERITY[counted] > REF_STATUS_SEVERITY[worst] ? counted : worst;
  }, "fresh");
}

/** How many of `featureIds` read each state, for a group's count. A Feature not judged is not counted. */
export function countVerdicts(
  featureIds: readonly FeatureId[],
  verdicts: Partial<MapVerdicts>,
): MapVerdictCounts {
  const counts: MapVerdictCounts = { fresh: 0, unknown: 0, stale: 0, broken: 0, uncaptured: 0 };
  for (const featureId of featureIds) {
    const verdict = verdicts[featureId];
    if (verdict) counts[verdict.state] += 1;
  }
  return counts;
}
