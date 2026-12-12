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
import type { MemberCalls, WorkspaceCall, WorkspaceConnection } from "./workspace-map";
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

// The same source site projects onto every pair of Features citing its files.
// Use coordinates rather than object identity so counts survive serialization.
function requestKey(caller: string, { call: request }: ApiCallEvidence) {
  return JSON.stringify([caller, evidencePath(request.file), request.line, request.offset, request.method, request.path]);
}

function routeKey(call: WorkspaceCall, { route }: ApiCallEvidence) {
  return JSON.stringify([call.to.projectId, evidencePath(route.file), route.line, route.offset, route.method, route.path]);
}

type Coverage = {
  route: string;
  uncertain: boolean;
  candidates: Map<ConnectionId, { index: number; evidence: ApiCallEvidence; anchor: string }>;
};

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
  const observations = new Map<string, Coverage>();
  const at = new Map<string, Set<string>>();
  calls.forEach((call, index) => {
    const along = eligible.filter((connection) => sameDirection(connection, call));
    for (const evidence of call.evidence) {
      const request = requestKey(call.from.projectId, evidence);
      const route = routeKey(call, evidence);
      const observation: Coverage = observations.get(request) ?? { route, uncertain: false, candidates: new Map() };
      observations.set(request, observation);
      if (observation.route !== route || evidence.certainty !== "certain") observation.uncertain = true;
      const sites = sitesOf(evidence);
      if (!sites) continue;
      const anchor = JSON.stringify([call.from.projectId, sites.request.map(unitKey).sort(), call.to.projectId, sites.route.map(unitKey).sort()]);
      at.set(anchor, (at.get(anchor) ?? new Set()).add(request));
      for (const connection of along) {
        if (cites(connection, call.from.projectId, sites.request) && cites(connection, call.to.projectId, sites.route)) {
          observation.candidates.set(connection.connection.connectionId, { index, evidence, anchor });
        }
      }
    }
  });

  const byConnection = new Map<ConnectionId, CallFold>();
  for (const { uncertain, candidates } of observations.values()) {
    if (uncertain || candidates.size !== 1) continue;
    for (const [connectionId, { index, evidence, anchor }] of candidates) {
      if (at.get(anchor)?.size !== 1) continue;
      const fold = byConnection.get(connectionId);
      if (fold) fold.covered.evidence.push(evidence);
      else byConnection.set(connectionId, {
        call: index, connectionId, covered: { ...calls[index]!, evidence: [evidence], certainty: "certain" },
      });
    }
  }
  return [...byConnection.values()];
}

/** `call` without the requests `folds` cover, or null when they cover every one. */
export function unfolded(call: WorkspaceCall, folds: readonly CallFold[]): WorkspaceCall | null {
  const covered = new Set(folds.flatMap((fold) => fold.covered.evidence.map((entry) => requestKey(fold.covered.from.projectId, entry))));
  const evidence = call.evidence.filter((entry) => !covered.has(requestKey(call.from.projectId, entry)));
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

/** A request can still have a raw arrow on another Feature pair. Keep the
 * union and each visible subset so toggling a kind never double counts it. */
export function callTotals(
  calls: readonly WorkspaceCall[], folds: readonly CallFold[], observations?: readonly MemberCalls[],
) {
  // Count before projecting. Multiple route matches share a request. Different checkouts
  // remain distinct even when they hold the same Project id and cannot be drawn.
  const observed = new Set<string>();
  for (const pair of observations ?? []) {
    for (const entry of pair.evidence) observed.add(requestKey(pair.from, entry));
  }
  const folded = new Set<string>();
  const remaining = new Set<string>();
  const foldedByCall: Record<string, number> = {};
  const covered = new Map<number, Set<string>>();
  for (const fold of folds) {
    const keys = covered.get(fold.call) ?? new Set<string>();
    for (const evidence of fold.covered.evidence) {
      const key = requestKey(fold.covered.from.projectId, evidence);
      folded.add(key);
      keys.add(key);
    }
    covered.set(fold.call, keys);
    foldedByCall[`call:${fold.call}`] = keys.size;
  }
  calls.forEach((call, index) => {
    for (const evidence of call.evidence) {
      const key = requestKey(call.from.projectId, evidence);
      if (!covered.get(index)?.has(key)) remaining.add(key);
    }
  });
  const projectedRequests = new Set([...folded, ...remaining]).size;
  return {
    requests: observations ? observed.size : projectedRequests,
    projectedRequests,
    foldedRequests: folded.size,
    foldedConnections: new Set(folds.map((fold) => fold.connectionId)).size,
    remainingRequests: remaining.size,
    foldedByCall,
  };
}

export type CallTotals = ReturnType<typeof callTotals>;

/** A request folded on one pair may still be drawn on a different pair. */
export function hiddenFoldedRequests(totals: CallTotals, hidden: ReadonlySet<string>): number {
  if (!hidden.has("connection")) return 0;
  return hidden.has("call") ? totals.foldedRequests : totals.projectedRequests - totals.remainingRequests;
}

export function visibleRequests(totals: CallTotals, raw: boolean, hidden: ReadonlySet<string>): number {
  if (raw) return hidden.has("call") ? 0 : totals.projectedRequests;
  if (hidden.has("call")) return hidden.has("connection") ? 0 : totals.foldedRequests;
  return hidden.has("connection") ? totals.remainingRequests : totals.projectedRequests;
}
