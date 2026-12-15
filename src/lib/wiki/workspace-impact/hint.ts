import type { ImpactAnalysis } from "./analysis";
import { hintContext } from "./artifact";
import {
  IMPACT_HINT_VERSION, type HintContext, type HintEvidence, type HintProjection, type ImpactDecision, type ImpactHint,
} from "./hint-schema";
import { orderedCoverage, safeMemberLabel } from "./render";
import type { ImpactCoverage, ImpactEvidence, ImpactItem, ImpactMember, ImpactReplay, ImpactTarget } from "./schema";
import { compareText, digest } from "./snapshot";

export const wireBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
export const hintAlias = (context: HintContext, id: string) => "c_" + digest([context.id, id]).slice(0, 24);

export function briefTarget({ kind, memberId, path, symbol, featureId, page }: ImpactTarget, members: ImpactMember[]) {
  return { member: members.findIndex(m => m.id === memberId), kind, path, symbol, featureId, page };
}

export function describeEvidence(row: ImpactEvidence): HintEvidence {
  const { kind, freshness, review, effect, referenceMatch, package: pkg, http, connection, change } = row;
  const strength = kind === "http-observation" ? "route-only" : kind === "package-dependency" ? "manifest-only"
    : kind === "connection" ? "stored" : kind === "hand-over" ? "user-transition"
    : kind === "feature-reference" || kind === "page-reference" ? "reference" : "input";
  return { kind, strength, freshness, review, effect, referenceMatch, package: pkg, http, connection, change };
}

export function emptyHint(decision: ImpactDecision, code: string, overflow = false): ImpactHint {
  return {
    version: IMPACT_HINT_VERSION, ...decision, context: null, status: "unavailable",
    ...(overflow && { overflow: true as const }), basis: null, members: [], origin: null, candidates: [], reasons: [],
    gaps: [{ stage: overflow ? "summary" : "scope", status: overflow || code === "analysis-deadline" ? "truncated" : "not-scanned", code }],
    omitted: { candidates: 0, evidence: 0, paths: 0, unknown: true },
    next: { search: [], verify: ["search-authorized-source", "report-unresolved-scope"], traceDownstream: true },
  };
}

export function scopeHint(
  hint: ImpactHint, members: ImpactMember[], memberId: string, coverage: readonly ImpactCoverage[],
) {
  // Keep the origin pin usable even if another checkout later acquires the same Project id.
  hint.members = members.map(({ id, projectId, name, checkout }) => ({
    id: id !== memberId && checkout === "resolved" && projectId ? projectId : id,
    name: safeMemberLabel(name) ?? "", ...(checkout !== "resolved" && { checkout }),
  }));
  const index = new Map(members.map(({ id }, i) => [id, i]));
  hint.origin = index.get(memberId)!;
  hint.gaps = orderedCoverage(coverage).filter(row => row.status !== "searched" &&
    (row.status !== "searched-without-matches" || row.stage === "changes")).map(({ memberId, ...row }) =>
    memberId ? { ...row, member: index.get(memberId)! } : row);
  hint.status = members[hint.origin].checkout === "unavailable" ? "unavailable" : hint.gaps.length ? "partial" : "bounded";
}

// Search strings come only from typed, bounded evidence. Never copy hunks, source
// lines, manifest versions, registry paths or free-form prose into an Agent prompt.
function suggest(input: ImpactReplay, evidence: Iterable<ImpactEvidence>, event: boolean) {
  const terms = new Set<string>();
  const verify = new Set(["current-source", "search-beyond-candidates", "report-unresolved-scope"]);
  function term(value?: string) {
    if (value && terms.size < 6 && wireBytes(value) <= 80) terms.add(value);
  }
  if (input.kind === "seeds") for (const seed of input.seeds) {
    if (seed.kind === "symbol") term(seed.symbol);
    if (seed.kind !== "feature") term(seed.path);
  }
  if (input.kind === "diff") verify.add("compare-supplied-diff-to-base");
  for (const row of evidence) {
    if (row.http) verify.add("method-service-and-fields");
    if (row.package) verify.add("imports-symbols-and-reexports");
    if (row.effect === "review-only") verify.add("review-only-links");
    if (row.change) {
      term(row.change.oldPath);
      term(row.change.path);
    }
    if (row.symbols) for (const name of [...row.symbols.removed, ...row.symbols.added, ...row.symbols.changed]) term(name);
    term(row.package?.name);
    term(row.from?.symbol);
    term(row.to.symbol);
  }
  if (event) verify.add("topic-payload-subscribers-and-storage-keys");
  return { search: [...terms], verify: [...verify], traceDownstream: true as const };
}

function gapsFor({ graph, result, packageGaps }: ImpactAnalysis, event: boolean): ImpactCoverage[] {
  const gaps = [...result.coverage, ...packageGaps];
  if (event) gaps.push({ stage: "relationships", status: "unsupported", code: "event-links-unmodeled" });
  for (const row of graph.evidence.values()) {
    const memberId = row.to.memberId;
    const path = row.locations.find(loc => loc.memberId === memberId)?.path;
    if (row.freshness === "stale" || row.freshness === "broken" || row.freshness === "gap" ||
      row.freshness === "uncaptured" || (row.freshness === "unknown" && !row.kind.endsWith("-seed"))) {
      gaps.push({ stage: row.kind === "connection" ? "relationships" : "references",
        status: "unavailable", code: row.freshness + "-" + row.kind, memberId, path });
    }
    if (row.http && row.effect === "review-only") {
      gaps.push({ stage: "http", status: "unavailable", code: "verify-http-attribution", memberId, path });
    }
    if (row.review === "unverified") gaps.push({
      stage: "relationships", status: "unavailable", code: "unverified-" + row.kind, memberId, path,
    });
  }
  for (const member of result.members) {
    if (member.revision.dirty && !gaps.some(g => g.memberId === member.id && g.code === "current-evidence-includes-dirty-content")) {
      gaps.push({ stage: "scope", status: "unavailable", code: "current-evidence-includes-dirty-content", memberId: member.id });
    }
  }
  return gaps;
}

function candidate(item: ImpactItem, analysis: ImpactAnalysis, hint: ImpactHint): ImpactHint["candidates"][number] {
  const { target, paths, reach } = item;
  const terminals = paths.map(path => analysis.graph.evidence.get(path.at(-1)!)!);
  const via = new Set<number>();
  const reasons = new Map(hint.reasons.map((reason, i) => [JSON.stringify(reason), i]));
  for (const row of terminals) {
    const meaning = describeEvidence(row);
    const key = JSON.stringify(meaning);
    const index = reasons.get(key) ?? hint.reasons.length;
    if (index === hint.reasons.length) {
      reasons.set(key, index);
      hint.reasons.push(meaning);
    }
    via.add(index);
  }
  const locations = terminals.flatMap(row => row.locations).filter(location =>
    location.memberId === target.memberId && (!target.path || target.path === location.path));
  const anchor = locations.find(loc => loc.basis === "current") ?? locations[0];
  return {
    id: hint.context ? hintAlias(hint.context, item.id) : undefined,
    ...briefTarget(target, analysis.result.members), reach, paths: paths.length, via: [...via],
    // A seed or an external proposal can name a file that has never existed
    // here. Keep its target distinct from a location actually observed.
    ...(anchor ? { anchor: { path: anchor.path, basis: anchor.basis, symbol: anchor.symbol, lines: anchor.lines } }
      : { searchWithin: target.kind === "feature" ? "feature" as const : "member" as const }),
  };
}

/** Prefer actionable consumer leads over repeating the caller's own input. One
 * alias covers every canonical path of one target, including divergent evidence. */
export function fitHint(analysis: ImpactAnalysis, projection: HintProjection, cacheAvailable = true) {
  const { graph, result, artifact } = analysis;
  const { decision, budget } = projection;
  const hint = emptyHint(decision, "not-scanned");
  hint.basis = result.input;
  const event = projection.event || !graph.items.some(i => i.target.memberId !== artifact.context.memberId);
  const gaps = gapsFor(analysis, event);
  if (!cacheAvailable) gaps.push({ stage: "detail", status: "unavailable", code: "analysis-context-cache-unavailable" });
  scopeHint(hint, result.members, artifact.context.memberId, gaps);
  hint.next = suggest(artifact.input, graph.evidence.values(), event);
  if (analysis.packageGaps.length) hint.next.verify.push("resolve-package-publisher");
  hint.context = cacheAvailable && hint.status !== "unavailable" ? hintContext(artifact.context, projection) : null;
  hint.omitted = {
    candidates: graph.items.length + graph.omitted.candidates, evidence: graph.evidence.size + graph.omitted.evidence,
    paths: graph.items.reduce((n, item) => n + item.paths.length, 0) + graph.omitted.paths,
    unknown: hint.gaps.length !== 0,
  };
  const issuedIds: string[] = [];
  if (wireBytes(hint) > budget.maxResponseBytes) {
    const overflow = emptyHint(decision, "safety-metadata-overflow", true);
    overflow.omitted = { ...hint.omitted, unknown: true };
    return { hint: overflow, issuedIds };
  }
  if (hint.status === "unavailable") return { hint, issuedIds };
  const rank = (item: ImpactItem) => (item.target.memberId === artifact.context.memberId ? 4 : 0)
    + (item.suggestedReads.some(r => r.memberId === item.target.memberId) ? 0 : 2)
    + Number(item.reason === "package-dependency");
  // Recreating the same fixture changes Workspace-salted ids. Order equivalent
  // leads by their registered member position and scoped target first.
  const keys = new Map(graph.items.map(item => [item, JSON.stringify(briefTarget(item.target, result.members))]));
  const ordered = [...graph.items].sort((a, b) => rank(a) - rank(b) ||
    a.paths[0].length - b.paths[0].length || compareText(keys.get(a)!, keys.get(b)!) || compareText(a.id, b.id));
  const shown = new Set<string>();
  for (const item of ordered) {
    if (hint.candidates.length >= budget.maxCandidates) break;
    const before = hint.reasons.length;
    const row = candidate(item, analysis, hint);
    hint.candidates.push(row);
    if (wireBytes(hint) > budget.maxResponseBytes) {
      hint.candidates.pop();
      hint.reasons.length = before;
      continue;
    }
    if (row.id) issuedIds.push(item.id);
    hint.omitted.candidates--;
    hint.omitted.paths -= item.paths.length;
    // A hint projects terminal semantics only. Intermediate records remain
    // available through expansion but count as omitted here.
    for (const path of item.paths) shown.add(path.at(-1)!);
    hint.omitted.evidence = graph.evidence.size + graph.omitted.evidence - shown.size;
  }
  if (!issuedIds.length) hint.context = null;
  if (hint.status === "bounded" && (hint.omitted.candidates || hint.omitted.evidence || hint.omitted.paths)) {
    hint.status = "partial";
  }
  return { hint, issuedIds };
}
