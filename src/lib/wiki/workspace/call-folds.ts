/**
 * Which derived **API call** requests the Workspace Feature map draws as an
 * approved `calls` **Connection** instead of a dotted arrow of their own
 * (COD-296). A presentation of the two, never a merge: the request stays in
 * every evidence list, the Connection in `workspace-map.json` is not
 * touched, and the raw arrows are one control away.
 *
 * A request folds into a Connection only when all of these hold:
 *
 * - the Connection was approved (no `unverified` mark) and its evidence
 *   reads **Fresh** now: a Stale, Broken, Unknown or unchecked one cannot
 *   vouch for code it no longer matches, or that nobody compared;
 * - its verb is `calls`, from the Feature whose files make the request to
 *   the Feature whose files serve it, each named by Project id and Feature
 *   id: the reverse direction, another verb or an External end never folds;
 * - its citations hold every **Reference** the request and its route sit
 *   at, as the relationship evidence anchors them (`call-coverage.ts` reads
 *   them, by the rules Discovery cites them by when it is approved), each
 *   under the member it names, with the exact path: no case folding.
 *
 * Equal ends alone never fold: a Connection written for one request does
 * not cover another between the same Features, and sites two requests
 * share, such as one cited function that makes both, name neither. A
 * request two such Connections cover, or whose sites cannot be anchored,
 * stays a derived arrow, since which one it belongs to is then a guess. A
 * **Hand-over** is what the user does next, not what the code calls, and
 * never folds.
 *
 * Free of Node imports: the view reads these shapes.
 */

import { referenceUnitKey, type ReferenceAnchor } from "@/lib/wiki/page/schema";
import type { ApiCallEvidence } from "./api-calls";
import type { WorkspaceCall, WorkspaceConnection } from "./workspace-map";
import type { ConnectionId } from "./workspace-map-file";

/**
 * The References a request and the route it reaches sit at, as a
 * Connection approved from Discovery cites them: the code enclosing each,
 * and a route's registration when it lies outside its handler.
 */
export type ObservationSites = { request: readonly ReferenceAnchor[]; route: readonly ReferenceAnchor[] };

/** The sites of one request, or null when they cannot be anchored safely. */
export type SiteReader = (evidence: ApiCallEvidence) => ObservationSites | null;

/** The requests of one derived call that one Connection covers. */
export type CallFold = {
  /** The call's place in the map's calls: its arrow is `call:<index>`. */
  call: number;
  connectionId: ConnectionId;
  /** The covered part of the call, in its evidence order; never empty. */
  covered: WorkspaceCall;
};

/** A path as the relationship evidence names one: `/` separated, no leading `./`. Never case folded. */
export const evidencePath = (path: string) => path.replace(/\\/g, "/").replace(/^(\.\/)+/, "");

const unitKey = (reference: ReferenceAnchor) =>
  `${reference.kind}:${referenceUnitKey({ ...reference, path: evidencePath(reference.path) })}`;

/** Whether `connection` can vouch for a request at all: approved, Fresh, and a `calls` between two Features. */
export function canFold({ connection, verdict, from, to }: WorkspaceConnection): boolean {
  return (
    connection.verb === "calls" &&
    connection.unverified !== true &&
    verdict?.state === "fresh" &&
    from.kind === "feature" &&
    to.kind === "feature"
  );
}

/** Whether `connection` runs from the Feature that makes `call` to the Feature that serves it. */
function sameDirection({ from, to }: WorkspaceConnection, call: WorkspaceCall): boolean {
  return (
    from.kind === "feature" &&
    to.kind === "feature" &&
    from.feature.projectId === call.from.projectId &&
    from.feature.featureId === call.from.featureId &&
    to.feature.projectId === call.to.projectId &&
    to.feature.featureId === call.to.featureId
  );
}

/** Whether every site is cited under the member that holds it. */
function cites(connection: WorkspaceConnection, projectId: string, sites: readonly ReferenceAnchor[]): boolean {
  if (sites.length === 0) return false;
  const cited = new Set(
    connection.connection.evidence.filter((entry) => entry.projectId === projectId).map((entry) => unitKey(entry.reference)),
  );
  return sites.every((site) => cited.has(unitKey(site)));
}

/**
 * Every request a Connection covers, by call. Decided per request, so a call
 * whose other requests no Connection covers keeps them as a derived arrow.
 * Depends on ids and References only: a renamed Feature, or the Connections
 * or their citations in another order, fold the same requests.
 */
export function foldCalls(
  calls: readonly WorkspaceCall[],
  connections: readonly WorkspaceConnection[],
  sitesOf: SiteReader,
): CallFold[] {
  const eligible = connections.filter(canFold);
  if (eligible.length === 0) return [];
  // The References a request and its route are cited by must name that one
  // request: two requests read at the same sites are told apart by nothing
  // the Connection cites, so neither folds.
  const at = new Map<string, Set<ApiCallEvidence>>();
  for (const call of calls) {
    for (const evidence of call.evidence) {
      const sites = sitesOf(evidence);
      if (!sites) continue;
      const key = JSON.stringify([call.from.projectId, sites.request.map(unitKey).sort(), call.to.projectId, sites.route.map(unitKey).sort()]);
      at.set(key, (at.get(key) ?? new Set()).add(evidence));
    }
  }
  const alone = new Set([...at.values()].flatMap((same) => (same.size === 1 ? [...same] : [])));
  const folds: CallFold[] = [];
  calls.forEach((call, index) => {
    const along = eligible.filter((connection) => sameDirection(connection, call));
    if (along.length === 0) return;
    const byConnection = new Map<ConnectionId, ApiCallEvidence[]>();
    for (const evidence of call.evidence) {
      const sites = sitesOf(evidence);
      if (!sites || !alone.has(evidence)) continue;
      const covering = along.filter(
        (connection) => cites(connection, call.from.projectId, sites.request) && cites(connection, call.to.projectId, sites.route),
      );
      if (covering.length !== 1) continue;
      const id = covering[0]!.connection.connectionId;
      const list = byConnection.get(id);
      if (list) list.push(evidence);
      else byConnection.set(id, [evidence]);
    }
    // In the Connections' file order.
    for (const connection of along) {
      const evidence = byConnection.get(connection.connection.connectionId);
      if (!evidence) continue;
      folds.push({
        call: index,
        connectionId: connection.connection.connectionId,
        covered: { ...call, evidence, certainty: evidence.some((entry) => entry.certainty === "certain") ? "certain" : "guess" },
      });
    }
  });
  return folds;
}

/** `call` without the requests `folds` cover, or null when they cover every one. */
export function unfolded(call: WorkspaceCall, folds: readonly CallFold[]): WorkspaceCall | null {
  const covered = new Set(folds.flatMap((fold) => fold.covered.evidence));
  const evidence = call.evidence.filter((entry) => !covered.has(entry));
  if (evidence.length === call.evidence.length) return call;
  if (evidence.length === 0) return null;
  return { ...call, evidence, certainty: evidence.some((entry) => entry.certainty === "certain") ? "certain" : "guess" };
}

/** How many requests `folds` draw as each Connection. */
export function foldedCounts(folds: readonly CallFold[]): Map<ConnectionId, number> {
  const counts = new Map<ConnectionId, number>();
  for (const fold of folds) counts.set(fold.connectionId, (counts.get(fold.connectionId) ?? 0) + fold.covered.evidence.length);
  return counts;
}
