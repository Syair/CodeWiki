/**
 * The verdict on a **Connection**'s evidence, apart from the judging in
 * `connection-drift.ts`: the Workspace Feature map's views are Client
 * Components and read these shapes, and the judge reaches the symbol parser,
 * which must stay out of the browser bundle.
 *
 * Each citation is judged against the checkout of the member it names, by
 * the rule Map evidence is (`drift/map-verdict.ts`): **Fresh**, **Stale**,
 * **Broken**, Unknown or `uncaptured`. A citation that cannot be judged
 * because its member is not on this machine, or its checkout cannot be read,
 * is a `gap`: named, never **Drift**.
 */

import { featureEvidenceState, type MapEvidenceStatus, type MapEvidenceVerdict } from "@/lib/drift/map-verdict-model";
import type { ConnectionEvidence, ConnectionId } from "./workspace-map-file";

/** What one citation reads now: a Map evidence status, or a gap that says why it was not judged. */
export type CitationStatus = MapEvidenceStatus | "gap";

export type CitationVerdict = Omit<MapEvidenceVerdict, "status"> & {
  projectId: ConnectionEvidence["projectId"];
  status: CitationStatus;
};

/**
 * - a Map evidence status: the worst of the citations judged, as a Feature's
 *   is, an uncaptured one counting as Unknown;
 * - `gap`: it cites code, and no citation could be judged here;
 * - `none`: it cites no code, so there is nothing to drift.
 */
export type ConnectionEvidenceState = MapEvidenceStatus | "gap" | "none";

export type ConnectionVerdict = {
  state: ConnectionEvidenceState;
  /** In the Connection's evidence order. */
  evidence: CitationVerdict[];
};

/** Every judged Connection's verdict, by its id. */
export type ConnectionVerdicts = Record<ConnectionId, ConnectionVerdict>;

/**
 * A Connection's state from its citations. A gap is never Drift, but it is a
 * citation nobody compared: beside Fresh ones it keeps the Connection from
 * reading Fresh, as an uncaptured entry keeps a Feature from it.
 */
export function connectionEvidenceState(evidence: readonly { status: CitationStatus }[]): ConnectionEvidenceState {
  if (evidence.length === 0) return "none";
  const judged = evidence.filter((entry): entry is { status: MapEvidenceStatus } => entry.status !== "gap");
  if (judged.length === 0) return "gap";
  const worst = featureEvidenceState(judged);
  return worst === "fresh" && judged.length < evidence.length ? "unknown" : worst;
}

/** Whether the code a Connection cites changed or went away since it was captured. */
export const isDrifted = (state: ConnectionEvidenceState | CitationStatus | undefined): boolean =>
  state === "stale" || state === "broken";
