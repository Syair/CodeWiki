/**
 * Read-only evidence for cross-member relationships. A request, a plausible
 * route, a service binding and a Feature citation answer different questions.
 * The legacy API diagram continues to use readApiCalls and placeCalls.
 */

import { setImmediate as nextTurn } from "node:timers/promises";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import { readFeatureMap } from "@/lib/wiki/feature-map/load";
import { readWikiProjectId, type ProjectId } from "@/lib/wiki/placement/policy";
import type { ReferenceAnchor } from "@/lib/wiki/page/schema";
import { matchPath } from "./api-calls";
import { judgeConnections, type ConnectionDriftDeps } from "./connection-drift";
import type { ConnectionVerdict } from "./connection-drift-model";
import { distinctHandOvers, handOverProblems, handOversInMemberMap } from "./cross-member-hand-overs";
import { joinRequestPath, parsePath, readHttpSurface, showPath, type HttpCall, type HttpPathLiteral, type KnownHttpDestination, type HttpMethod, type HttpRoute, type HttpSurface } from "./http-routes";
import { accessMemberSource, memberName } from "./members";
import { indexFeatureCitations, locateRelationshipSource, missingRelationshipSource, type RelationshipSource } from "./relationship-attribution";
import type { MapMember } from "./workspace-map";
import { handOverKey, type Connection, type CrossMemberHandOver } from "./workspace-map-file";
import { readWorkspaceMapState, type WorkspaceMapState } from "./workspace-map-store";

export type { FeatureAttribution, RelationshipSource } from "./relationship-attribution";

export type RelationshipGap = {
  kind: "missing-member" | "missing-project-id" | "missing-feature-map" | "incomplete-scan" | "duplicate-project-id";
  /** Machine-local registry identity. Never used in a stable observation key. */
  memberIdentity: string;
  message: string;
};

export type RelationshipMember = MapMember & {
  scan: { calls: number; routes: number; truncated: boolean } | null;
  /** Source byte digests keyed by the exact repository-relative spelling returned by the scan. */
  sourceFingerprints: ReadonlyMap<string, string>;
};

export type RouteMatch = "exact" | "compatible" | "ambiguous";
export type ServiceResolution = "corroborated" | "inferred" | "unresolved";

export type RelationshipSite = RelationshipSource & {
  memberIdentity: string;
  projectId: ProjectId | null;
  line: number;
  offset?: number;
  /** Exact span in the fingerprinted source text. */
  observation?: { start: number; end: number };
  pathLiteral?: HttpPathLiteral;
  /** A route decorator can lie outside the handler Reference used for attribution. */
  excerptReference?: ReferenceAnchor;
};

export type RouteObservation = {
  /** Null when either Project id is missing. */
  key: string | null;
  callee: RelationshipSite;
  route: HttpRoute;
  routeMatch: RouteMatch;
  /** Whether this is a most-specific route of this member. Ties are preserved. */
  preferred: boolean;
  serviceResolution: ServiceResolution;
};

export type RequestObservation = {
  caller: RelationshipSite;
  call: HttpCall;
  /** Ranked plausible routes retained within the pair limits, including local alternatives. */
  matches: RouteObservation[];
  deferredMatches: number;
  matchingMembers: number;
  /** Member identities and observed route counts before pair retention limits. */
  matchedMembers: readonly { memberIdentity: string; matches: number }[];
  hasOverlappingRoutes: boolean;
  matchingStatus: "complete" | "incomplete" | "unresolved";
};

export type ExistingRelationship =
  | { kind: "connection"; key: string; review: "approved" | "unverified"; connection: Connection; freshness: ConnectionVerdict }
  | { kind: "hand-over"; key: string; review: "approved" | "unverified"; handOver: CrossMemberHandOver; freshness: "none"; problems: string[] };

export type WorkspaceRelationshipEvidence = {
  workspaceId: string;
  members: RelationshipMember[];
  gaps: RelationshipGap[];
  requests: RequestObservation[];
  /** Discovered pairs are a lower bound when matching did not finish. */
  pairs: { discovered: number; retained: number; deferred: number };
  routeMatching: { shapes: number; comparisons: number; incompleteShapes: number; incompleteRequests: number };
  existing: ExistingRelationship[];
  workspaceMap: WorkspaceMapState;
};

/** A caller-scoped association backed by known configuration. No association is inferred from host or member names. */
export type ServiceBinding = {
  callerProjectId: ProjectId;
  destination: KnownHttpDestination;
  calleeProjectId: ProjectId;
  /** Known path prefix for append-only joining when the scanner only saw a base expression. */
  pathPrefix?: string;
};

export type CollectRelationshipEvidenceInput = {
  /** Stable Workspace id, not the path to its save location. */
  workspaceId: string;
  members: readonly ResolvedMember[];
  location: string | null;
  elsewhereHandOvers?: readonly CrossMemberHandOver[];
  serviceBindings?: readonly ServiceBinding[];
  /** Discovery deduplicates from workspaceMap without adjudicating existing evidence. */
  includeExisting?: boolean;
  /** Discovery needs excerpt bounds that are distinct from attribution. */
  includeExcerptDetails?: boolean;
  signal?: AbortSignal;
};

type Reading = {
  member: RelationshipMember;
  surface: HttpSurface | null;
  sources: Map<string, Map<number, RelationshipSource>>;
  gaps: RelationshipGap[];
};

const compareText = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const normalizedRequestPath = ({ segments }: Pick<HttpCall, "segments">) =>
  showPath(segments.map((segment) => segment.kind === "param" ? { kind: "param" } : segment));

function anchorKey(anchor: ReferenceAnchor): readonly unknown[] {
  if (anchor.kind === "symbol") return [anchor.kind, anchor.path, anchor.symbol];
  if (anchor.kind === "lines") return [anchor.kind, anchor.path, ...anchor.lines];
  return [anchor.kind, anchor.path];
}

/** Names the request/route pair without snapshot content, registry identity or parameter variable names. */
export function requestRouteObservationKey(
  caller: Pick<RelationshipSite, "projectId" | "anchor">,
  callee: Pick<RelationshipSite, "projectId" | "anchor">,
  call: Pick<HttpCall, "segments" | "method">,
): string | null {
  if (!caller.projectId || !callee.projectId || !call.method) return null;
  return JSON.stringify([caller.projectId, anchorKey(caller.anchor), callee.projectId, anchorKey(callee.anchor), call.method, normalizedRequestPath(call)]);
}

async function readMember(
  resolved: ResolvedMember,
  { signal, includeExcerptDetails }: Pick<CollectRelationshipEvidenceInput, "signal" | "includeExcerptDetails">,
  readSurface: typeof readHttpSurface,
  prepared?: MapMember,
): Promise<Reading> {
  signal?.throwIfAborted();
  const name = memberName(resolved);
  const { identity } = resolved;
  const gaps: RelationshipGap[] = [];
  const sources = new Map<string, Map<number, RelationshipSource>>();
  const sourceFingerprints = new Map<string, string>();
  const gap = (kind: RelationshipGap["kind"], message: string) => gaps.push({ kind, memberIdentity: identity, message });
  const access = prepared ? null : await accessMemberSource(resolved);
  signal?.throwIfAborted();
  if (access?.ok === false || (prepared && !prepared.cwd)) {
    const note = access?.ok === false ? access.gap.message : prepared?.note ?? "The member's source is unavailable.";
    gap("missing-member", note);
    return {
      member: { identity, name, projectId: null, map: null, note, scan: null, sourceFingerprints },
      surface: null, sources, gaps,
    };
  }
  const member = prepared ?? await readRelationshipMember(resolved, access!.target, gap);
  signal?.throwIfAborted();
  const { cwd, map } = member;
  const citations = indexFeatureCitations(map);
  const surface = await readSurface(cwd!, {
    signal,
    inspectSyntax: true,
    includeExcerptDetails,
    onScannedFile: (file, fingerprint) => {
      signal?.throwIfAborted();
      sourceFingerprints.set(file, fingerprint);
    },
    onSource: ({ file, text, routes, calls, symbols }) => {
      signal?.throwIfAborted();
      sources.set(file, locateRelationshipSource(file, text, [...routes, ...calls], citations.get(file) ?? [], symbols));
      signal?.throwIfAborted();
    },
  });
  signal?.throwIfAborted();
  if (surface.truncated) gap("incomplete-scan", `${name}'s HTTP scan skipped unreadable source or reached a scan limit.`);
  return {
    member: {
      ...member,
      note: gaps[0]?.message ?? null,
      scan: { calls: surface.calls.length, routes: surface.routes.length, truncated: surface.truncated },
      sourceFingerprints,
    },
    surface, sources, gaps,
  };
}

async function readRelationshipMember(
  resolved: ResolvedMember,
  { cwd, wikiDir }: { cwd: string; wikiDir: string },
  gap: (kind: RelationshipGap["kind"], message: string) => void,
): Promise<MapMember> {
  const { identity } = resolved;
  const name = memberName(resolved);
  const [id, loaded] = await Promise.all([readWikiProjectId(wikiDir), readFeatureMap(wikiDir)]);
  const projectId = id.kind === "valid" ? id.id : null;
  const map = loaded.load.status === "ok" ? loaded.load.map : null;
  if (id.kind !== "valid") {
    gap("missing-project-id", "problem" in id ? id.problem :
      id.kind === "invalid" ? `${name} has an invalid Project id.` : `${name} has no Project id.`);
  }
  if (!map) {
    gap("missing-feature-map", loaded.load.status === "missing"
      ? `${name} has no Feature map at ${loaded.load.path}.`
      : `${name}'s Feature map at ${loaded.load.path} could not be loaded (${loaded.load.status}).`);
  }
  return { identity, name, projectId, map, cwd, wikiDir, revision: loaded.revision, note: null };
}

function site(reading: Reading, source: HttpCall | HttpRoute): RelationshipSite {
  const { file, line, offset, endOffset, pathLiteral } = source;
  const excerptReference: ReferenceAnchor | undefined = "excerptLines" in source && source.excerptLines
    ? { kind: "lines", path: file, lines: source.excerptLines }
    : undefined;
  return {
    ...(reading.sources.get(file)?.get(offset ?? line) ?? missingRelationshipSource(file, line)),
    memberIdentity: reading.member.identity, projectId: reading.member.projectId, line, offset,
    ...(offset !== undefined && endOffset !== undefined && { observation: { start: offset, end: endOffset } }),
    ...(pathLiteral && { pathLiteral }),
    ...(excerptReference && { excerptReference }),
  };
}

type LocatedRoute = { owner: Reading; route: HttpRoute };

function routeIndex(readings: readonly Reading[]): Map<HttpMethod | null, Map<string | null, LocatedRoute[]>> {
  const index = new Map<HttpMethod | null, Map<string | null, LocatedRoute[]>>();
  for (const owner of readings) {
    for (const route of owner.surface?.routes ?? []) {
      const heads = index.get(route.method) ?? new Map<string | null, LocatedRoute[]>();
      index.set(route.method, heads);
      const first = route.segments[0];
      const head = first?.kind === "literal" ? first.text : null;
      const routes = heads.get(head) ?? [];
      heads.set(head, routes);
      routes.push({ owner, route });
    }
  }
  // The comparison limit cuts through this traversal, so even discarded routes
  // need a stable order before a request starts matching.
  for (const [method, heads] of index) {
    const sorted = [...heads].sort(([a], [b]) => a === b ? 0 : a === null ? 1 : b === null ? -1 : compareText(a, b));
    for (const [, bucket] of sorted) bucket.sort(compareRoutes);
    index.set(method, new Map(sorted));
  }
  return index;
}

// Compare route specificity from left to right. A path that ends here beats one with a trailing catch-all.
const segmentRank = { literal: 3, param: 2, rest: 0 } as const;
function compareSpecificity(a: HttpRoute, b: HttpRoute): number {
  for (let i = 0; i < Math.max(a.segments.length, b.segments.length); i++) {
    const [left, right] = [a.segments[i], b.segments[i]];
    const difference = (right ? segmentRank[right.kind] : 1) - (left ? segmentRank[left.kind] : 1);
    if (difference) return difference;
  }
  return Number(a.method === null) - Number(b.method === null);
}

function servesRequest(call: HttpCall, route: HttpRoute): boolean {
  const requiredRest = route.segments.findIndex((segment) => segment.kind === "rest" && segment.required);
  if (requiredRest >= call.segments.length && !call.segments.some((segment) => segment.kind === "rest")) return false;
  return matchPath(call.segments, route.segments) !== null;
}

const compareRoutes = (a: LocatedRoute, b: LocatedRoute) => compareSpecificity(a.route, b.route) ||
  compareText(a.owner.member.identity, b.owner.member.identity) || compareText(a.route.path, b.route.path) ||
  compareText(a.route.file, b.route.file) || a.route.line - b.route.line ||
  (a.route.offset ?? 0) - (b.route.offset ?? 0) || compareText(a.route.framework, b.route.framework);

// Keep route conflicts visible without letting repeated calls expand a Cartesian product.
const MAX_ROUTES_PER_REQUEST = 32;
const MAX_WORKSPACE_PAIRS = 8_000;
const MAX_ROUTE_COMPARISONS = 100_000;
const MATCH_BATCH = 1_024;
type MatchedRoutes = {
  top: LocatedRoute[];
  byOwner: Map<Reading, number>;
  total: number;
  complete: boolean;
};

async function matchingRoutes(
  call: HttpCall,
  index: ReturnType<typeof routeIndex>,
  work: { comparisons: number },
  signal?: AbortSignal,
): Promise<MatchedRoutes> {
  const top: LocatedRoute[] = [];
  const byOwner = new Map<Reading, number>();
  let total = 0;
  const first = call.segments[0];
  for (const method of [call.method, null]) {
    const heads = index.get(method);
    if (!heads) continue;
    const buckets = first?.kind === "literal" ? [heads.get(first.text) ?? [], heads.get(null) ?? []] : heads.values();
    for (const bucket of buckets) {
      for (const entry of bucket) {
        if (work.comparisons === MAX_ROUTE_COMPARISONS) return { top, byOwner, total, complete: false };
        work.comparisons++;
        if (work.comparisons % MATCH_BATCH === 0) {
          await nextTurn();
          signal?.throwIfAborted();
        }
        if (!servesRequest(call, entry.route)) continue;
        total++;
        byOwner.set(entry.owner, (byOwner.get(entry.owner) ?? 0) + 1);
        const at = top.findIndex((other) => compareRoutes(entry, other) < 0);
        if (at >= 0) {
          top.splice(at, 0, entry);
          if (top.length > MAX_ROUTES_PER_REQUEST) top.pop();
        } else if (top.length < MAX_ROUTES_PER_REQUEST) {
          top.push(entry);
        }
      }
    }
  }
  return { top, byOwner, total, complete: true };
}

function bindingKey(projectId: ProjectId, destination: KnownHttpDestination): string {
  return JSON.stringify([projectId, destination.kind, destination.value]);
}

function resolveBoundPath(call: HttpCall, bindings: readonly ServiceBinding[], bound: ProjectId | null): HttpCall {
  if (!bound || call.pathResolution !== "prefix-required") return call;
  const { pendingBase, ...request } = call;
  // withBase compares against the full base URL to decide whether to prepend it.
  if (pendingBase?.join !== "append") return call;
  const prefixes = new Set(bindings.flatMap(({ pathPrefix }) => pathPrefix === undefined ? [] : [pathPrefix]));
  if (prefixes.size !== 1) return call;
  const [prefix] = prefixes;
  if (!prefix?.startsWith("/")) return call;
  const path = joinRequestPath(prefix, pendingBase.suffix, pendingBase.join);
  if (path === null) return call;
  const segments = parsePath(path);
  return { ...request, segments, path: showPath(segments), pathResolution: undefined };
}

type Shape = {
  call: HttpCall;
  result?: MatchedRoutes;
  members?: RequestObservation["matchedMembers"];
};

/** Ordered routers can dispatch a less specific route first. */
const isOrdered = (route: HttpRoute) => route.framework === "express" || route.framework === "fastapi";

async function observeRequests(
  readings: readonly Reading[],
  bindings: readonly ServiceBinding[],
  duplicates: ReadonlySet<ProjectId>,
  signal?: AbortSignal,
): Promise<Pick<WorkspaceRelationshipEvidence, "requests" | "pairs" | "routeMatching">> {
  const byDestination = new Map<string, ServiceBinding[]>();
  for (const binding of bindings) {
    const key = bindingKey(binding.callerProjectId, binding.destination);
    const list = byDestination.get(key);
    if (list) list.push(binding);
    else byDestination.set(key, [binding]);
  }
  const shapes = new Map<string, Shape>();
  const worklist: { reading: Reading; call: HttpCall; bound: ProjectId | null; shape: Shape | null }[] = [];
  const incomplete = readings.some(({ surface }) => !surface || surface.truncated);
  for (const reading of readings) {
    const calls = [...reading.surface?.calls ?? []].sort((a, b) =>
      compareText(a.file, b.file) || a.line - b.line || (a.offset ?? 0) - (b.offset ?? 0) || compareText(a.method ?? "", b.method ?? "") ||
      compareText(a.path, b.path) || compareText(a.text, b.text));
    for (const sourceCall of calls) {
      if (worklist.length % MATCH_BATCH === MATCH_BATCH - 1) await nextTurn();
      signal?.throwIfAborted();
      const { destination } = sourceCall;
      const { projectId } = reading.member;
      const scoped = destination && destination.kind !== "unresolved" && projectId
        ? byDestination.get(bindingKey(projectId, destination)) ?? [] : [];
      const owners = new Set(scoped.map(({ calleeProjectId }) => calleeProjectId));
      const bound = owners.size === 1 ? scoped[0]!.calleeProjectId : null;
      const call = resolveBoundPath(sourceCall, scoped, bound);
      let shape: Shape | null = null;
      if (call.method && !call.pathResolution) {
        const key = JSON.stringify([call.method, normalizedRequestPath(call)]);
        shape = shapes.get(key) ?? { call };
        shapes.set(key, shape);
      }
      worklist.push({ reading, call, bound, shape });
    }
  }

  // Share the bounded summary by request shape, regardless of where requests recur in the scan.
  const index = routeIndex(readings);
  const work = { comparisons: 0 };
  let incompleteShapes = 0;
  let evaluated = 0;
  for (const shape of shapes.values()) {
    if (++evaluated % MATCH_BATCH === 0) await nextTurn();
    signal?.throwIfAborted();
    const result = await matchingRoutes(shape.call, index, work, signal);
    shape.result = result;
    shape.members = Array.from(result.byOwner, ([owner, matches]) => ({ memberIdentity: owner.member.identity, matches }))
      .sort((a, b) => compareText(a.memberIdentity, b.memberIdentity));
    if (!result.complete) incompleteShapes++;
  }

  const requests: RequestObservation[] = [];
  let discovered = 0;
  let retained = 0;
  let incompleteRequests = 0;
  for (const { reading, call, bound, shape } of worklist) {
    if (requests.length % MATCH_BATCH === MATCH_BATCH - 1) await nextTurn();
    signal?.throwIfAborted();
    const caller = site(reading, call);
    const result = shape?.result;
    const routes = result?.top.slice(0, MAX_WORKSPACE_PAIRS - retained) ?? [];
    discovered += result?.total ?? 0;
    retained += routes.length;
    if (result && !result.complete) incompleteRequests++;
    const retainedByOwner = new Map<Reading, HttpRoute[]>();
    for (const { owner, route } of routes) {
      const same = retainedByOwner.get(owner);
      if (same) same.push(route);
      else retainedByOwner.set(owner, [route]);
    }
    const concrete = call.segments.every((segment) => segment.kind === "literal");
    const matches = routes.map(({ owner, route }): RouteObservation => {
      const callee = site(owner, route);
      const same = retainedByOwner.get(owner)!;
      const preferred = compareSpecificity(route, same[0]!) === 0;
      const ambiguous = !result!.complete || result!.byOwner.get(owner)! > same.length ||
        (same.length > 1 && (!concrete || same.some((other) => other !== route &&
          (isOrdered(other) || isOrdered(route) || compareSpecificity(route, other) === 0))));
      const exact = concrete && route.method === call.method && route.path === call.path;
      let serviceResolution: ServiceResolution = "unresolved";
      if (caller.projectId && callee.projectId && !duplicates.has(caller.projectId) && !duplicates.has(callee.projectId)) {
        if (bound === callee.projectId) serviceResolution = "corroborated";
        else if (!call.destination && !call.absolute && !incomplete && result!.complete && result!.byOwner.size === 1) {
          serviceResolution = "inferred";
        }
      }
      return {
        key: requestRouteObservationKey(caller, callee, call), callee, route, preferred, serviceResolution,
        routeMatch: ambiguous ? "ambiguous" : exact ? "exact" : "compatible",
      };
    });
    const total = result?.total ?? 0;
    const matchingMembers = result?.byOwner.size ?? 0;
    requests.push({
      caller, call, matches,
      deferredMatches: total - matches.length,
      matchingMembers,
      matchedMembers: shape?.members ?? [],
      hasOverlappingRoutes: total > matchingMembers,
      matchingStatus: !result ? "unresolved" : result.complete ? "complete" : "incomplete",
    });
  }
  return {
    requests, pairs: { discovered, retained, deferred: discovered - retained },
    routeMatching: { shapes: shapes.size, comparisons: work.comparisons, incompleteShapes, incompleteRequests },
  };
}

async function existingRelationships(
  input: CollectRelationshipEvidenceInput,
  state: WorkspaceMapState,
  members: readonly RelationshipMember[],
  connectionDrift?: ConnectionDriftDeps,
): Promise<ExistingRelationship[]> {
  const connections = state.status === "ok" ? state.connections : [];
  const held = state.status === "ok" ? state.handOvers : [];
  const legacy = members.flatMap(({ map, projectId }) => map && projectId ? handOversInMemberMap(map, projectId) : []);
  const elsewhere = (input.elsewhereHandOvers ?? []).filter(({ from }) =>
    members.some(({ map, projectId }) => projectId === from.projectId && map?.features.some(({ featureId }) => featureId === from.featureId)));
  const verdicts = await judgeConnections(connections, members, { ...connectionDrift, signal: input.signal });
  const relationships: ExistingRelationship[] = connections.map((connection) => ({
    kind: "connection",
    key: JSON.stringify(["connection", input.workspaceId, connection.connectionId]),
    connection,
    review: connection.unverified ? "unverified" : "approved",
    freshness: verdicts[connection.connectionId]!,
  }));
  for (const handOver of distinctHandOvers([...held, ...elsewhere, ...legacy])) {
    relationships.push({
      kind: "hand-over", key: handOverKey(handOver), handOver,
      review: handOver.unverified ? "unverified" : "approved", freshness: "none",
      problems: handOverProblems(handOver, members),
    });
  }
  return relationships.sort((a, b) => compareText(a.key, b.key));
}

/** Collect one HTTP surface per readable member. Call again to read a later snapshot. */
export async function collectWorkspaceRelationshipEvidence(
  input: CollectRelationshipEvidenceInput,
  deps: {
    readSurface?: typeof readHttpSurface;
    connectionDrift?: ConnectionDriftDeps;
    prepared?: { members: ReadonlyMap<string, MapMember>; workspaceMap: WorkspaceMapState };
  } = {},
): Promise<WorkspaceRelationshipEvidence> {
  const { signal, workspaceId, includeExcerptDetails } = input;
  signal?.throwIfAborted();
  const resolved = new Map(input.members.map((member) => [member.identity, member]));
  const readings: Reading[] = [];
  // A bounded file read per member is still expensive across a large Workspace.
  // Process members in order to bound simultaneous filesystem and parser work.
  for (const identity of [...resolved.keys()].sort(compareText)) {
    readings.push(await readMember(resolved.get(identity)!, { signal, includeExcerptDetails },
      deps.readSurface ?? readHttpSurface, deps.prepared?.members.get(identity)));
  }
  const members = readings.map(({ member }) => member);
  const gaps = readings.flatMap((reading) => reading.gaps);
  const ids = new Set<ProjectId>();
  const duplicates = new Set<ProjectId>();
  for (const { projectId } of members) {
    if (!projectId) continue;
    if (ids.has(projectId)) duplicates.add(projectId);
    else ids.add(projectId);
  }
  for (const { identity, projectId, name } of members) {
    if (projectId && duplicates.has(projectId)) {
      gaps.push({ kind: "duplicate-project-id", memberIdentity: identity, message: `${name} shares Project id ${projectId} with another member.` });
    }
  }
  const workspaceMap = deps.prepared?.workspaceMap ?? await readWorkspaceMapState(input.location);
  signal?.throwIfAborted();
  const existing = input.includeExisting === false
    ? []
    : await existingRelationships(input, workspaceMap, members, deps.connectionDrift);
  signal?.throwIfAborted();
  const observations = await observeRequests(readings, input.serviceBindings ?? [], duplicates, signal);
  return { workspaceId, members, gaps, ...observations, existing, workspaceMap };
}
