import { createHash } from "node:crypto";
import { z } from "zod";
import type { ReferenceAnchor } from "@/lib/wiki/page/schema";
import type { RelationshipCandidate, RelationshipDetail } from "@/lib/wiki/workspace/relationship-candidates";
import type { RelationshipSite } from "@/lib/wiki/workspace/relationship-evidence";
import type { WorkspaceBasis, WorkspaceMemberBasis } from "@/lib/wiki/workspace/workspace-basis";
import { isExactSourcePath } from "./sealed-source";

const candidateId = z.string().regex(/^c_[0-9a-f]{64}$/);
const evidenceId = z.string().regex(/^e_[0-9a-f]{64}$/);

export const DiscoveryAnswerSchema = z.strictObject({
  decisions: z.array(z.strictObject({
    candidateId,
    decision: z.enum(["connection", "hand-over", "already-covered", "no-relation", "undetermined"]),
    evidenceIds: z.array(evidenceId).max(3),
    justification: z.string().min(1).max(320),
  })).max(30),
});

type Answer = z.infer<typeof DiscoveryAnswerSchema>;
export type Decision = Answer["decisions"][number];
export const EvidenceRequestSchema = z.strictObject({ candidateId, evidenceId, side: z.enum(["caller", "route"]) });
export type EvidenceSide = z.infer<typeof EvidenceRequestSchema>["side"];

function wireId(prefix: "c" | "e", scope: string, key: string): string {
  return prefix + "_" + createHash("sha256").update(JSON.stringify([scope, key])).digest("hex");
}

export const discoveryCandidateId = (workspaceId: string, candidate: Pick<RelationshipCandidate, "key">) =>
  wireId("c", workspaceId, candidate.key);
export const discoveryEvidenceId = (id: string, detail: RelationshipDetail) =>
  wireId("e", id, detail.match.key);

// Authored labels, snippets and Agent prose are data. Withhold filesystem paths
// in free text in addition to keeping the typed local fields private.
export function publicText(value: string, max: number): string {
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "")
    // Delimiters can contain spaces, for example a Markdown link destination
    // or a quoted Windows path. Keep the delimiters and withhold their path.
    .replace(/([[(<"'`])(?:[a-z]:[\\/]+|\\?\/+|\\{2,})[^\s[\]<>()"'`][^[\]\r\n<>()"'`]*(?=[\])>"'`])/giu, "$1[path]")
    .replace(/(?<![\p{L}\p{N}.\\/-])(?:[a-z]:[\\/]+[^\s[\]<>()"'`*,;]*|(?:\\?\/+|\\{2,})[^\s[\]<>()"'`*,;\\/][^\s[\]<>()"'`*,;]*)/giu, "[path]")
    .slice(0, max).toWellFormed();
}

export function publicEnd(end: RelationshipCandidate["from"]) {
  return {
    projectId: end.projectId,
    featureId: end.featureId,
    memberName: publicText(end.memberName, 100),
    featureName: publicText(end.feature.name, 120),
    goal: publicText(end.feature.userGoal, 140),
    boundary: publicText(end.feature.boundary, 140),
  };
}

function publicSite(site: RelationshipSite) {
  return {
    path: isExactSourcePath(site.anchor.path) ? site.anchor.path.slice(0, 220).toWellFormed() : "[path withheld]",
    line: site.line,
    attribution: site.attribution.kind,
    ...(site.anchor.kind === "symbol" && { symbol: publicText(site.anchor.symbol, 100) }),
  };
}

export function describeEvidence(id: string, detail: RelationshipDetail) {
  // These two paths are parsed HTTP paths. Source paths come only from sealed References.
  return {
    id,
    method: detail.call.method,
    requestPath: detail.call.path.slice(0, 180).toWellFormed(),
    routePath: detail.match.route.path.slice(0, 180).toWellFormed(),
    caller: publicSite(detail.caller),
    route: publicSite(detail.match.callee),
    preferred: detail.match.preferred,
    routeMatch: detail.match.routeMatch,
    ownership: detail.match.serviceResolution,
    ownershipReason: detail.match.serviceResolution === "corroborated" ? "A caller-scoped service binding identifies this member." :
      detail.match.serviceResolution === "inferred" ? "A relative request matches routes in just this member." :
        "The scan could not establish which member receives this request.",
    ...(detail.match.serviceResolution === "corroborated" && detail.call.destination && {
      binding: { kind: detail.call.destination.kind },
    }),
    alternativeRoutes: detail.alternativeRoutes.length,
    competingRoutes: detail.alternativeRoutes.slice(0, 3).map(({ route, callee, routeMatch, preferred }) => ({
      projectId: callee.projectId, path: route.path.slice(0, 120).toWellFormed(), method: route.method, routeMatch, preferred,
    })),
    routingComplete: !detail.incomplete && !!detail.call.method && !!detail.call.path && detail.match.route.methodCoverage !== "unknown",
  };
}

export type EvidenceDescription = ReturnType<typeof describeEvidence>;
export type EvidenceReview = EvidenceDescription & {
  previews?: { caller: string; route: string; callerTruncated: boolean; routeTruncated: boolean };
};

export type DiscoveryRow = {
  candidateId: string;
  verb: "calls";
  from: ReturnType<typeof publicEnd>;
  to: ReturnType<typeof publicEnd>;
  evidence: EvidenceReview[];
  omittedSamples: number;
  decision: Decision["decision"];
  evidenceIds: string[];
  justification: string | null;
  committable: boolean;
  ownershipConfirmed: boolean;
  reason: string | null;
};

export type EvidenceDependency = {
  projectId: RelationshipCandidate["from"]["projectId"];
  reference: ReferenceAnchor;
  excerptReference?: ReferenceAnchor;
  line: number;
  fingerprint: string;
};

export type CandidateDependencies = {
  members: Extract<WorkspaceMemberBasis, { status: "ok" }>[];
  pairs: Map<string, { caller: EvidenceDependency; route: EvidenceDependency }>;
  committableEvidenceIds: string[];
};

export type DiscoveryProposal = {
  basis: WorkspaceBasis;
  dependencies: Map<string, CandidateDependencies>;
  rows: DiscoveryRow[];
};

/** The roster contains only complete, sealed pairs shown in this batch. */
export function checkDiscoveryAnswer(
  answer: Answer,
  roster: ReadonlyMap<string, ReadonlySet<string>>,
): { value: Map<string, Decision> } | { errors: string[] } {
  const decisions = new Map<string, Decision>();
  for (const decision of answer.decisions) {
    const evidence = roster.get(decision.candidateId);
    if (!evidence) return { errors: ["A candidate ID is outside this batch."] };
    if (decisions.has(decision.candidateId)) return { errors: ["A candidate ID occurs twice."] };
    const ids = new Set(decision.evidenceIds);
    if (ids.size !== decision.evidenceIds.length) return { errors: ["An evidence ID occurs twice in a decision."] };
    if ([...ids].some((id) => !evidence.has(id))) return { errors: ["An evidence ID is outside its candidate."] };
    if (decision.decision === "connection" && !ids.size) return { errors: ["A connection must cite a complete pair."] };
    if (!decision.justification.trim()) return { errors: ["A decision must have a justification."] };
    decisions.set(decision.candidateId, decision);
  }
  return { value: decisions };
}

function evidenceProblem(pair: EvidenceDescription): string | null {
  if (!pair.routingComplete) return "Routing is incomplete or the HTTP method or path is unknown.";
  if (pair.routeMatch === "ambiguous") return "The preferred HTTP route is ambiguous.";
  if (!pair.preferred) return "This is an alternative to the preferred HTTP route.";
  if (pair.caller.attribution === "file-only" || pair.route.attribution === "file-only") {
    return "File-only attribution does not establish the Feature at both ends.";
  }
  if (pair.caller.attribution === "unresolved" || pair.route.attribution === "unresolved") {
    return "Feature attribution could not be established at both ends.";
  }
  if (pair.ownership === "unresolved") return "Destination ownership is unresolved.";
  return null;
}

export function applyDiscoveryDecision(
  row: DiscoveryRow,
  dependencies: CandidateDependencies,
  decision: Decision | undefined,
  unjudgedReason: string,
): DiscoveryRow {
  if (!decision) return { ...row, reason: unjudgedReason };
  const cited = row.evidence.filter((pair) => decision.evidenceIds.includes(pair.id));
  const eligible = cited.filter((pair) => !evidenceProblem(pair));
  const differentMembers = dependencies.members.length === 2 && row.from.projectId !== row.to.projectId;
  const committable = decision.decision === "connection" && differentMembers && eligible.length > 0;
  const ownershipConfirmed = committable && eligible.some((pair) => pair.ownership === "corroborated");
  dependencies.committableEvidenceIds = committable
    ? eligible.filter((pair) => !ownershipConfirmed || pair.ownership === "corroborated").map(({ id }) => id)
    : [];
  const reason = (() => {
    switch (decision.decision) {
      case "hand-over": return "HTTP evidence does not establish a user Hand-over.";
      case "already-covered": return "The Agent assessed the relationship as already covered.";
      case "no-relation": return "The Agent found no relationship.";
      case "undetermined": return "The Agent could not determine the relationship.";
      case "connection":
        if (!differentMembers) return "The endpoints need two different registered Project ids.";
        if (!committable) return cited.map(evidenceProblem).find(Boolean) ?? "A complete cited pair is required.";
        return ownershipConfirmed ? null : "Member not confirmed. Approving asserts that the request reaches this member.";
    }
  })();
  return {
    ...row,
    decision: decision.decision,
    evidenceIds: decision.evidenceIds,
    justification: publicText(decision.justification.trim(), 320).trim(),
    committable,
    ownershipConfirmed,
    reason,
  };
}
