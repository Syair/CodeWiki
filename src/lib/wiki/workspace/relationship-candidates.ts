import { CHARS_PER_TOKEN, estimateTokens } from "@/lib/agents/token-usage";
import type { Feature } from "@/lib/wiki/feature-map/schema";
import type { ConnectionEvidenceState } from "./connection-drift-model";
import type { HttpCall } from "./http-routes";
import type { RequestObservation, RouteObservation, WorkspaceRelationshipEvidence } from "./relationship-evidence";
import type { ConnectionEnd, ConnectionVerb } from "./workspace-map-file";

export type RelationshipVerb = ConnectionVerb | "hands-over-to";

export type RelationshipFeatureEnd = Extract<ConnectionEnd, { kind: "feature" }> & {
  memberName: string;
  feature: Pick<Feature, "name" | "userGoal" | "actor" | "expectedOutcome" | "boundary" | "nonGoals">;
};

export type RelationshipDetail = {
  call: Pick<HttpCall, "method" | "path" | "text" | "destination">;
  caller: RequestObservation["caller"];
  match: RouteObservation & { key: string };
  alternativeRoutes: RouteObservation[];
  incomplete?: boolean;
};

type RelatedConnection = { key: string; review: "approved" | "unverified"; freshness: ConnectionEvidenceState };

export type RelationshipCandidate = {
  key: string;
  verb: "calls";
  from: RelationshipFeatureEnd;
  to: RelationshipFeatureEnd;
  observations: RelationshipDetail[];
  existingConnections: RelatedConnection[];
};

export type SelectedRelationshipCandidate = Omit<RelationshipCandidate, "observations"> & {
  observationCount: number;
  details: RelationshipDetail[];
  omittedDetails: number;
};

export type RelationshipBudget = { tokens: number; candidates: number; detailSamples: number };

// Proposed starting points for discovery. These are not measured thresholds.
export const DEFAULT_RELATIONSHIP_BUDGET: Readonly<RelationshipBudget> = {
  tokens: 8_000, candidates: 30, detailSamples: 3,
};

export type RelationshipSelection = {
  candidates: SelectedRelationshipCandidate[];
  /** The budget applies to this exact rendered text. The default format is JSON Lines. */
  text: string;
  estimatedTokens: number;
  discovered: number;
  evaluated: number;
  deferred: number;
  deferredForTokens: number;
  deferredForCandidateLimit: number;
  omittedDetails: number;
  truncated: boolean;
};

export type RelationshipObservationBudget = { tokens: number; observations: number; memberIdentity?: string };

export type RelationshipObservationSelection = {
  observations: RequestObservation[];
  text: string;
  estimatedTokens: number;
  discovered: number;
  deferred: number;
  /** Known inbound request-route pairs without a retained route for the selected member. */
  deferredInboundPairs: number;
  truncated: boolean;
};

const compareText = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const stableEnd = (end: ConnectionEnd) => end.kind === "feature" ? [end.kind, end.projectId, end.featureId] : [end.kind, end.key];

/** Directed relationship identity. A stored Connection's own id is additionally scoped to its Workspace. */
export function relationshipCandidateKey(from: ConnectionEnd, to: ConnectionEnd, verb: RelationshipVerb): string {
  return JSON.stringify([stableEnd(from), stableEnd(to), verb]);
}

function compareEvidenceQuality(a: RelationshipDetail, b: RelationshipDetail): number {
  return Number(!b.incomplete && b.match.preferred && b.match.routeMatch !== "ambiguous") -
    Number(!a.incomplete && a.match.preferred && a.match.routeMatch !== "ambiguous") ||
    Number(b.match.serviceResolution === "corroborated") - Number(a.match.serviceResolution === "corroborated") ||
    Number(b.match.serviceResolution === "inferred") - Number(a.match.serviceResolution === "inferred") ||
    Number(b.match.routeMatch === "exact") - Number(a.match.routeMatch === "exact") ||
    Number(b.caller.attribution.kind === "symbol") - Number(a.caller.attribution.kind === "symbol") ||
    Number(b.match.callee.attribution.kind === "symbol") - Number(a.match.callee.attribution.kind === "symbol");
}

function compareDetail(a: RelationshipDetail, b: RelationshipDetail): number {
  return compareEvidenceQuality(a, b) || compareText(a.match.key, b.match.key) ||
    a.caller.line - b.caller.line || (a.caller.offset ?? 0) - (b.caller.offset ?? 0) ||
    a.match.callee.line - b.match.callee.line || (a.match.callee.offset ?? 0) - (b.match.callee.offset ?? 0) ||
    compareText(JSON.stringify(a.call.destination) ?? "", JSON.stringify(b.call.destination) ?? "") ||
    compareText(a.call.text, b.call.text);
}

function featureAt(site: RequestObservation["caller"], features: ReadonlyMap<string, Map<string, RelationshipFeatureEnd>>, includeUncertain: boolean) {
  const { attribution, projectId } = site;
  if (!projectId || attribution.features.length !== 1 ||
      (!includeUncertain && attribution.kind !== "symbol" && attribution.kind !== "line-range")) return;
  return features.get(site.memberIdentity)?.get(attribution.features[0]!.featureId);
}

/** Rank cross-member Feature calls with enough source evidence to review. All other observations stay in the collection. */
export function buildRelationshipCandidates(
  evidence: WorkspaceRelationshipEvidence,
  { includeUncertain = false } = {},
): RelationshipCandidate[] {
  const features = new Map<string, Map<string, RelationshipFeatureEnd>>();
  const callTargets = new Set(evidence.members.filter(({ scan }) => scan && !scan.truncated).map(({ identity }) => identity));
  for (const { identity, name: memberName, map, projectId } of evidence.members) {
    if (!projectId || !map) continue;
    features.set(identity, new Map(map.features.map((feature) => {
      const { featureId, name, userGoal, actor, expectedOutcome, boundary, nonGoals } = feature;
      return [featureId, { kind: "feature", projectId, featureId, memberName, feature: { name, userGoal, actor, expectedOutcome, boundary, nonGoals } }];
    })));
  }
  const existing = new Map<string, RelatedConnection[]>();
  for (const entry of evidence.existing) {
    if (entry.kind !== "connection") continue;
    const { from, to, verb } = entry.connection;
    const key = relationshipCandidateKey(from, to, verb);
    const list = existing.get(key) ?? [];
    list.push({ key: entry.key, review: entry.review, freshness: entry.freshness.state });
    existing.set(key, list);
  }

  const candidates = new Map<string, { candidate: RelationshipCandidate; observations: Map<string, RelationshipDetail> }>();
  for (const { caller, call, matches, deferredMatches, matchingStatus } of evidence.requests) {
    // A selected sample must include its competing routes.
    const incomplete = deferredMatches > 0 || matchingStatus !== "complete";
    if (incomplete && !includeUncertain) continue;
    const from = featureAt(caller, features, includeUncertain);
    if (!from) continue;
    for (const match of matches) {
      if (!match.key) continue;
      const incompleteRoute = incomplete || !callTargets.has(match.callee.memberIdentity);
      if (!includeUncertain && (incompleteRoute || !match.preferred || match.route.methodCoverage === "unknown" ||
          match.routeMatch === "ambiguous" || match.serviceResolution === "unresolved")) continue;
      const to = featureAt(match.callee, features, includeUncertain);
      if (!to || from.projectId === to.projectId) continue;
      const key = relationshipCandidateKey(from, to, "calls");
      let group = candidates.get(key);
      if (!group) {
        group = {
          candidate: { key, verb: "calls", from, to, observations: [], existingConnections: existing.get(key) ?? [] },
          observations: new Map(),
        };
        candidates.set(key, group);
      }
      const detail: RelationshipDetail = {
        call: { method: call.method, path: call.path, text: call.text, ...(call.destination ? { destination: call.destination } : {}) },
        caller,
        match: { ...match, key: match.key },
        alternativeRoutes: matches.filter((other) => other !== match),
        ...(incompleteRoute && { incomplete: true }),
      };
      const previous = group.observations.get(match.key);
      if (!previous || compareDetail(detail, previous) < 0) group.observations.set(match.key, detail);
    }
  }
  for (const { candidate, observations } of candidates.values()) candidate.observations = [...observations.values()].sort(compareDetail);
  return [...candidates.values()].map(({ candidate }) => candidate).sort(compareCandidate);
}

function compareCandidate(a: RelationshipCandidate, b: RelationshipCandidate): number {
  return compareEvidenceQuality(a.observations[0]!, b.observations[0]!) ||
    b.observations.length - a.observations.length || compareText(a.key, b.key);
}

function selected(candidate: RelationshipCandidate, details: RelationshipDetail[]): SelectedRelationshipCandidate {
  const { observations, ...rest } = candidate;
  return {
    ...rest,
    observationCount: observations.length,
    details,
    omittedDetails: observations.length - details.length,
  };
}

/** Select ranked candidates with at least one whole detail each, then spend remaining budget on more details. */
export function selectRelationshipCandidates(
  ranked: readonly RelationshipCandidate[],
  budget: Partial<RelationshipBudget> = {},
  render: (candidate: SelectedRelationshipCandidate) => string = JSON.stringify,
): RelationshipSelection {
  const limits = { ...DEFAULT_RELATIONSHIP_BUDGET, ...budget };
  if (!Number.isSafeInteger(limits.tokens) || limits.tokens < 0 ||
      !Number.isSafeInteger(limits.candidates) || limits.candidates < 0 ||
      !Number.isSafeInteger(limits.detailSamples) || limits.detailSamples < 1) {
    throw new RangeError("Relationship budgets require nonnegative whole limits and at least one detail sample.");
  }
  if (ranked.some(({ observations }) => observations.length === 0)) {
    throw new RangeError("A relationship candidate requires at least one supporting observation.");
  }
  const rows: { candidate: RelationshipCandidate; first: RelationshipDetail; selection: SelectedRelationshipCandidate; text: string }[] = [];
  let remaining = limits.tokens * CHARS_PER_TOKEN;
  let evaluated = 0;
  let deferredForTokens = 0;
  for (const candidate of [...ranked].sort(compareCandidate)) {
    if (rows.length === limits.candidates) break;
    evaluated++;
    let row: (typeof rows)[number] | undefined;
    for (const first of candidate.observations) {
      const selection = selected(candidate, [first]);
      const text = render(selection) + "\n";
      if (text.length <= remaining) {
        row = { candidate, first, selection, text };
        break;
      }
    }
    if (!row) {
      deferredForTokens++;
      continue;
    }
    rows.push(row);
    remaining -= row.text.length;
  }
  for (const row of rows) {
    // A sample is indivisible. If the next one costs too much, the omitted count keeps that gap visible.
    for (const sample of row.candidate.observations) {
      if (row.selection.details.length === limits.detailSamples) break;
      if (sample === row.first) continue;
      const selection = selected(row.candidate, [...row.selection.details, sample].sort(compareDetail));
      const text = render(selection) + "\n";
      const cost = text.length - row.text.length;
      if (cost > remaining) continue;
      remaining -= cost;
      row.selection = selection;
      row.text = text;
    }
  }
  const text = rows.map((row) => row.text).join("");
  const candidates = rows.map((row) => row.selection);
  const deferred = ranked.length - candidates.length;
  const omittedDetails = candidates.reduce((count, candidate) => count + candidate.omittedDetails, 0);
  return {
    candidates, text, estimatedTokens: estimateTokens(text), discovered: ranked.length, evaluated, deferred,
    deferredForTokens, deferredForCandidateLimit: ranked.length - evaluated, omittedDetails,
    truncated: deferred > 0 || omittedDetails > 0,
  };
}

/** Budget complete request observations for a WorkspaceBrief, even when no Feature map exists. */
export function selectRelationshipObservations(
  evidence: WorkspaceRelationshipEvidence,
  budget: Partial<RelationshipObservationBudget> = {},
  render: (request: RequestObservation) => string = JSON.stringify,
): RelationshipObservationSelection {
  const { tokens = DEFAULT_RELATIONSHIP_BUDGET.tokens, observations: limit = DEFAULT_RELATIONSHIP_BUDGET.candidates, memberIdentity } = budget;
  if (!Number.isSafeInteger(tokens) || tokens < 0 || !Number.isSafeInteger(limit) || limit < 0) {
    throw new RangeError("Observation budgets require nonnegative whole limits.");
  }
  let deferredInboundPairs = 0;
  let discovered = 0;
  const scoped: RequestObservation[] = [];
  for (const request of evidence.requests) {
    if (memberIdentity === undefined || request.caller.memberIdentity === memberIdentity) {
      discovered++;
      scoped.push(request);
      continue;
    }
    const inbound = request.matchedMembers.find((member) => member.memberIdentity === memberIdentity);
    if (!inbound) continue;
    discovered++;
    const retained = request.matches.filter(({ callee }) => callee.memberIdentity === memberIdentity).length;
    deferredInboundPairs += inbound.matches - retained;
    if (retained > 0) scoped.push(request);
  }
  const observations: RequestObservation[] = [];
  const rows: string[] = [];
  let remaining = tokens * CHARS_PER_TOKEN;
  for (const request of scoped) {
    if (observations.length === limit) break;
    const row = render(request) + "\n";
    if (row.length > remaining) continue;
    remaining -= row.length;
    observations.push(request);
    rows.push(row);
  }
  const text = rows.join("");
  const deferred = discovered - observations.length;
  return {
    observations, text, estimatedTokens: estimateTokens(text), discovered, deferred, deferredInboundPairs,
    truncated: deferred > 0 || deferredInboundPairs > 0 || evidence.routeMatching.incompleteRequests > 0 ||
      observations.some(({ deferredMatches }) => deferredMatches > 0),
  };
}
