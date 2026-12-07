import { setImmediate as nextTurn } from "node:timers/promises";
import { CHARS_PER_TOKEN } from "@/lib/agents/token-usage";
import { repositorySourcePathKey } from "@/lib/repository-path";
import {
  buildRelationshipCandidates,
  DEFAULT_RELATIONSHIP_BUDGET,
  selectRelationshipCandidates,
  selectRelationshipObservations,
  type RelationshipBudget,
  type RelationshipCandidate,
} from "@/lib/wiki/workspace/relationship-candidates";
import type {
  ExistingRelationship,
  RelationshipMember,
  RelationshipSite,
  RequestObservation,
  RouteObservation,
  WorkspaceRelationshipEvidence,
} from "@/lib/wiki/workspace/relationship-evidence";
import type { ConnectionEnd } from "@/lib/wiki/workspace/workspace-map-file";
import type { ProposalWorkspace } from "./proposal";

export type WorkspaceBrief = ProposalWorkspace & {
  name: string;
  /** Exactly the Workspace text sent to the Agent, including rules and counts. */
  text: string;
  /** All observed request spans in this member, including rows left out of the prompt. */
  requestRanges: ReadonlyMap<string, readonly (readonly [number, number])[]>;
  /** The source snapshot that gives the request ranges their meaning. */
  sourceFingerprints: ReadonlyMap<string, string>;
};

export const MAX_WORKSPACE_MEMBER_FEATURES = 60;

const RULES = `\n## Other projects in this Workspace

Propose only Features backed by code in your own repository. Read source only in your own repository. For a new cross-member Hand-over, use \`{ "project": "<Project id>", "feature": "<Feature id>", "transition": { "path": "src/checkout.ts", "lines": [21, 21] } }\` with ids from the remote Feature list. Keep existing Hand-overs in the local Feature map when replacing its list.

API observations describe requests and possible routes. A Connection is a stored system relationship. A Hand-over describes what the user does next. An HTTP call alone does not prove a user transition. Cite a separate local symbol or line range showing the user-visible transition in \`transition\`. Choose a Reference that excludes request lines. Do not re-propose existing relationships or propose Connections. Do not invent backend Features, remote ids, files, or symbols. Record missing or ambiguous evidence in \`unknowns\`.
`;

const SECTIONS = {
  gaps: "\n### Evidence gaps\n",
  existing: "\n### Existing relationships\n",
  candidates: "\n### API candidates\n",
  requests: "\n### API observations\n",
  features: "\n### Remote Features\n",
};

type Counts = Record<"gaps" | "relationships" | "candidates" | "candidateSamples" | "requests" | "routes" |
  "inboundPairs" | "incompleteRequests" | "workspacePairs" | "features", number>;

function omissions(counts: Counts): string {
  const { gaps, relationships, candidates, candidateSamples, requests, routes, inboundPairs, incompleteRequests, workspacePairs, features } = counts;
  return `\nOmitted/deferred: ${gaps} gaps, ${relationships} existing relationships, ${candidates} candidates, ${candidateSamples} samples of listed candidates, ${requests} requests, ${routes} routes of listed requests, ${features} remote Features. Scan limits: ${inboundPairs} inbound pairs without retained routes, ${workspacePairs} deferred pairs and ${incompleteRequests} requests with incomplete route matching across the Workspace.\n`;
}

// Reserve an upper bound for every counter before any evidence is rendered.
const COUNTER_MAX = Number.MAX_SAFE_INTEGER;
const RESERVED = RULES.length + Object.values(SECTIONS).join("").length + omissions({
  gaps: COUNTER_MAX, relationships: COUNTER_MAX, candidates: COUNTER_MAX, candidateSamples: COUNTER_MAX,
  requests: COUNTER_MAX, routes: COUNTER_MAX, inboundPairs: COUNTER_MAX, incompleteRequests: COUNTER_MAX, features: COUNTER_MAX,
  workspacePairs: COUNTER_MAX,
}).length;

function siteText(site: RelationshipSite, members: ReadonlyMap<string, RelationshipMember>): string {
  const { attribution, anchor } = site;
  const ids = attribution.features.slice(0, 8).map(({ featureId }) => featureId);
  const omitted = attribution.features.length - ids.length;
  const stale = attribution.staleLineReferences?.length ?? 0;
  return `${members.get(site.memberIdentity)?.name ?? "Unknown member"} (Project id ${site.projectId ?? "unknown"}) ` +
    `${anchor.path}:${site.line}${anchor.kind === "symbol" ? ` ${anchor.symbol}` : ""} ` +
    `[source ${site.freshness}; attribution ${attribution.kind}${ids.length ? `: ${ids.join(", ")}` : ""}` +
    `${omitted ? `, ${omitted} omitted` : ""}${attribution.features.length > 1 ? "; ambiguous" : ""}` +
    `${stale ? `; ${stale} stale line References` : ""}]`;
}

function routeText(match: RouteObservation, members: ReadonlyMap<string, RelationshipMember>): string {
  const { callee, route } = match;
  return `${route.method ?? (route.methodCoverage === "unknown" ? "unknown method" : "any method")} ${route.path} ` +
    `(${route.framework}) at ${siteText(callee, members)}. Match ${match.routeMatch}; ownership ${match.serviceResolution}; ` +
    `evidence id ${match.key ?? "unavailable"}.`;
}

type End = ConnectionEnd | Extract<ExistingRelationship, { kind: "hand-over" }>["handOver"]["from"];
const projectOf = (end: End) => "projectId" in end ? end.projectId : null;
const endText = (end: End) => "projectId" in end ? `${end.projectId}/${end.featureId}` : `External ${end.key}`;
const ends = (entry: ExistingRelationship) => entry.kind === "connection" ? entry.connection : entry.handOver;

function relationshipText(entry: ExistingRelationship): string {
  const { from, to } = ends(entry);
  const direction = `${endText(from)} → ${endText(to)}`;
  if (entry.kind === "connection") {
    return `- Connection ${entry.connection.connectionId} (${entry.review}, evidence ${entry.freshness.state}): ${direction} (${entry.connection.verb})\n`;
  }
  return `- Hand-over ${entry.key} (${entry.review}${entry.problems.length > 0 ? ", unresolved end" : ""})\n`;
}

type MemberRequests = {
  matched: RequestObservation[];
  unmatched: RequestObservation[];
  inboundRequestsDeferred: number;
  inboundPairsDeferred: number;
};

/** Index the shared observations once, so selected members do not each revisit the whole scan. */
export async function indexWorkspaceEvidence(evidence: WorkspaceRelationshipEvidence, signal: AbortSignal) {
  const requests = new Map<string, MemberRequests>();
  const requestRanges = new Map<string, Map<string, [number, number][]>>();
  const candidates = new Map<string, RelationshipCandidate[]>();
  const deferredShapes = new Map<RequestObservation["matchedMembers"], { total: number; callers: Map<string, number> }>();
  function scope(identity: string): MemberRequests {
    const held = requests.get(identity);
    if (held) return held;
    const created = { matched: [], unmatched: [], inboundRequestsDeferred: 0, inboundPairsDeferred: 0 };
    requests.set(identity, created);
    return created;
  }
  for (const [index, request] of evidence.requests.entries()) {
    if (index % 256 === 0) {
      await nextTurn();
      signal.throwIfAborted();
    }
    const caller = request.caller.memberIdentity;
    const files = requestRanges.get(caller) ?? new Map<string, [number, number][]>();
    const path = repositorySourcePathKey(request.call.file);
    const ranges = files.get(path) ?? [];
    ranges.push([request.call.line, request.call.endLine ?? request.call.line]);
    files.set(path, ranges);
    requestRanges.set(caller, files);
    const hasRemote = request.matchingMembers > 1 ||
      (request.matchingMembers === 1 && request.matchedMembers[0]?.memberIdentity !== caller);
    const local = !request.call.absolute && !request.call.destination;
    // A matching local route says nothing about a request with an explicit destination.
    if (local && !hasRemote && request.matchingStatus === "complete" && request.matchingMembers > 0) continue;
    const outgoing = scope(caller);
    (hasRemote ? outgoing.matched : outgoing.unmatched).push(request);
    const seen = new Set<string>();
    for (const { callee: { memberIdentity } } of request.matches) {
      if (memberIdentity === caller) continue;
      const incoming = scope(memberIdentity);
      if (!seen.has(memberIdentity)) {
        seen.add(memberIdentity);
        incoming.matched.push(request);
        if (request.deferredMatches > 0) incoming.inboundRequestsDeferred--;
      }
      if (request.deferredMatches > 0) incoming.inboundPairsDeferred--;
    }
    if (request.deferredMatches > 0) {
      // COD-293 shares matchedMembers by request shape. Count unretained pairs
      // once per shape rather than expanding every repeated call to every owner.
      const group = deferredShapes.get(request.matchedMembers) ?? { total: 0, callers: new Map<string, number>() };
      group.total++;
      group.callers.set(caller, (group.callers.get(caller) ?? 0) + 1);
      deferredShapes.set(request.matchedMembers, group);
    }
  }
  for (const [owners, { total, callers }] of deferredShapes) {
    for (const { memberIdentity, matches } of owners) {
      const inbound = total - (callers.get(memberIdentity) ?? 0);
      if (inbound === 0) continue;
      const incoming = scope(memberIdentity);
      incoming.inboundRequestsDeferred += inbound;
      incoming.inboundPairsDeferred += inbound * matches;
    }
  }
  for (const candidate of buildRelationshipCandidates(evidence)) {
    const { caller, match } = candidate.observations[0]!;
    for (const identity of [caller.memberIdentity, match.callee.memberIdentity]) {
      const list = candidates.get(identity);
      if (list) list.push(candidate);
      else candidates.set(identity, [candidate]);
    }
  }
  return {
    evidence, requests, candidates, requestRanges,
    members: new Map(evidence.members.map((member) => [member.identity, member])),
  };
}

type WorkspaceEvidenceIndex = Awaited<ReturnType<typeof indexWorkspaceEvidence>>;

export function buildWorkspaceBrief(
  name: string,
  index: WorkspaceEvidenceIndex,
  self: string,
  budget: Partial<RelationshipBudget> = {},
): WorkspaceBrief {
  const limits = { ...DEFAULT_RELATIONSHIP_BUDGET, ...budget };
  const { evidence, members } = index;
  const title = `\nWorkspace: ${JSON.stringify(name.slice(0, 160))}${name.length > 160 ? " (name shortened)" : ""}\n`;
  let remaining = limits.tokens * CHARS_PER_TOKEN - RESERVED;
  if (!Number.isSafeInteger(limits.tokens * CHARS_PER_TOKEN) || remaining < 0) {
    throw new RangeError(`Workspace context must allow at least ${Math.ceil(RESERVED / CHARS_PER_TOKEN)} tokens for rules and counts.`);
  }
  const reserve = Math.floor(remaining / 5);
  const take = (row: string, available = remaining) => {
    if (row.length > Math.min(remaining, available)) return "";
    remaining -= row.length;
    return row;
  };
  const projectId = members.get(self)?.projectId ?? null;
  const eligible = new Map<string, Set<string>>();
  const remember = (identity: string, featureId: string) => {
    if (identity === self) return;
    const ids = eligible.get(identity);
    if (ids) ids.add(featureId);
    else eligible.set(identity, new Set([featureId]));
  };
  const rememberSite = (site: RelationshipSite) => {
    for (const { featureId } of site.attribution.features.slice(0, 8)) remember(site.memberIdentity, featureId);
  };

  const related = evidence.existing.filter((entry) => {
    const { from, to } = ends(entry);
    return projectId && (projectOf(from) === projectId || projectOf(to) === projectId);
  });
  const heldHandOvers = new Set<string>();
  for (const entry of related) {
    if (entry.kind === "hand-over" && entry.review === "approved" && entry.handOver.from.projectId === projectId) {
      const { from, to } = entry.handOver;
      heldHandOvers.add(JSON.stringify([from.featureId, to.projectId, to.featureId]));
    }
  }

  const titleText = take(title);
  let gaps = "";
  let gapsShown = 0;
  for (const gap of evidence.gaps) {
    const row = take(`- ${members.get(gap.memberIdentity)?.name ?? "Unknown member"}: ${gap.kind}\n`, reserve - gaps.length);
    gaps += row;
    if (row) gapsShown++;
  }
  if (evidence.workspaceMap.status !== "ok") {
    const row = take(`- Workspace map: ${evidence.workspaceMap.status}\n`, reserve - gaps.length);
    gaps += row;
    if (row) gapsShown++;
  }

  let existing = "";
  let relationshipsShown = 0;
  const byProject = new Map(evidence.members.flatMap((member) => member.projectId ? [[member.projectId, member] as const] : []));
  for (const entry of related) {
    const row = take(relationshipText(entry), reserve - existing.length);
    existing += row;
    if (!row) continue;
    relationshipsShown++;
    for (const end of [ends(entry).from, ends(entry).to]) {
      if (!("projectId" in end)) continue;
      const member = byProject.get(end.projectId);
      if (member) remember(member.identity, end.featureId);
    }
  }

  // Leave room for independent user transitions even when the API sections fill their shares.
  const catalogAllowance = Math.floor(remaining / 5);
  const candidates = selectRelationshipCandidates(index.candidates.get(self) ?? [], {
    ...limits, tokens: Math.floor((remaining - catalogAllowance) / (2 * CHARS_PER_TOKEN)),
  }, (candidate) => [
    `- Candidate ${candidate.key}. Samples ${candidate.details.length}/${candidate.observationCount}. ` +
      (candidate.existingConnections[0] ? "A Connection is already stored for this candidate." : "Unapproved API evidence."),
    ...candidate.details.map(({ call, caller, match, alternativeRoutes }) =>
      `  ${call.method} ${call.path} at ${siteText(caller, members)} → ${routeText(match, members)} ` +
      `Alternative routes: ${alternativeRoutes.length}.`),
  ].join("\n"));
  remaining -= candidates.text.length;
  for (const { details } of candidates.candidates) {
    for (const { caller, match } of details) {
      rememberSite(caller);
      rememberSite(match.callee);
    }
  }

  const requests = index.requests.get(self);
  const sampleRoutes = (request: RequestObservation) => request.matches.filter(({ callee }) =>
    request.caller.memberIdentity === self ? callee.memberIdentity !== self : callee.memberIdentity === self,
  ).slice(0, limits.detailSamples);
  const observations = selectRelationshipObservations({
    ...evidence, requests: requests ? [...requests.matched, ...requests.unmatched] : [],
  }, {
    observations: limits.candidates, tokens: Math.floor((remaining - catalogAllowance) / CHARS_PER_TOKEN),
  }, (request) => {
    const { caller, call, matchingStatus, matchingMembers, deferredMatches } = request;
    const matches = sampleRoutes(request);
    const direction = caller.memberIdentity === self ? "Outgoing" : "Incoming";
    return [
      `- ${direction} ${call.method ?? "unknown method"} ${call.path} at ${siteText(caller, members)}. ` +
        `Destination ${call.destination?.kind ?? "relative or unknown"}; matching ${matchingStatus}; ` +
        `${matchingMembers} possible members, ${request.matches.length + deferredMatches - matches.length} other routes.`,
      ...matches.map((match) => `  → ${routeText(match, members)}`),
    ].join("\n");
  });
  remaining -= observations.text.length;
  let routesOmitted = 0;
  for (const request of observations.observations) {
    rememberSite(request.caller);
    const matches = sampleRoutes(request);
    for (const { callee } of matches) rememberSite(callee);
    routesOmitted += request.matches.length + request.deferredMatches - matches.length;
  }

  const duplicateIds = new Set(evidence.gaps.filter(({ kind }) => kind === "duplicate-project-id").map(({ memberIdentity }) => memberIdentity));
  const shown = new Map<string, { name: string; projectId: string; features: { featureId: string; name: string }[]; text: string }>();
  let featuresOmitted = 0;
  // Give API endpoints first choice of the unreserved space. The remaining
  // catalog can name independent user transitions to any readable member.
  for (const relatedFeatures of [true, false]) {
    for (const member of evidence.members) {
      if (member.identity === self || !member.projectId || duplicateIds.has(member.identity) || !member.map) continue;
      const ids = eligible.get(member.identity);
      if (relatedFeatures && !ids) continue;
      const entry = shown.get(member.identity) ?? { name: member.name, projectId: member.projectId, features: [], text: "" };
      for (const feature of member.map.features) {
        if (relatedFeatures !== (ids?.has(feature.featureId) ?? false)) continue;
        const heading = entry.text ? "" : `\n#### ${member.name}\nProject id: ${member.projectId}\n`;
        const available = relatedFeatures ? remaining - Math.floor(catalogAllowance / 2) : remaining;
        if (entry.features.length === MAX_WORKSPACE_MEMBER_FEATURES ||
            heading.length + feature.userGoal.length + feature.name.length + feature.featureId.length + 8 > available) {
          featuresOmitted++;
          continue;
        }
        const row = take(`${heading}- ${feature.featureId} — ${feature.name}: ${feature.userGoal}\n`, available);
        entry.features.push({ featureId: feature.featureId, name: feature.name });
        entry.text += row;
      }
      if (entry.features.length) shown.set(member.identity, entry);
    }
  }
  const catalog = [...shown.values()];
  const featuresText = catalog.map(({ text }) => text).join("");

  const section = (key: keyof typeof SECTIONS, body: string) => body ? SECTIONS[key] + body : "";
  const text = RULES + titleText + section("gaps", gaps) + section("existing", existing) +
    section("candidates", candidates.text) + section("requests", observations.text) + section("features", featuresText) +
    omissions({
      gaps: evidence.gaps.length + Number(evidence.workspaceMap.status !== "ok") - gapsShown,
      relationships: related.length - relationshipsShown, candidates: candidates.deferred,
      candidateSamples: candidates.omittedDetails,
      requests: observations.deferred + (requests?.inboundRequestsDeferred ?? 0), routes: routesOmitted,
      inboundPairs: requests?.inboundPairsDeferred ?? 0, incompleteRequests: evidence.routeMatching.incompleteRequests,
      workspacePairs: evidence.pairs.deferred,
      features: featuresOmitted,
    });
  return { name, members: catalog.map(({ name, projectId, features }) => ({ name, projectId, features })),
    heldHandOvers, text, requestRanges: index.requestRanges.get(self) ?? new Map(),
    sourceFingerprints: members.get(self)?.sourceFingerprints ?? new Map() };
}
