import { OperationError } from "@/lib/outcome";
import { readImpactArtifact, writeImpactArtifact } from "./artifact";
import { directImpact, freezeInput } from "./direct";
import { EvidenceReader } from "./evidence";
import { relationships } from "./relationships";
import { fitDetail, fitSummary, variedPaths } from "./render";
import {
  DEFAULT_IMPACT_LIMITS, ImpactReplaySchema, WORKSPACE_IMPACT_VERSION, WorkspaceImpactDetailRequestSchema, WorkspaceImpactRequestSchema,
  type ImpactCoverage, type ImpactLimits, type ImpactReplay, type WorkspaceImpactDetail, type WorkspaceImpactSummary,
} from "./schema";
import { loadImpactScope } from "./scope";
import { digest, scanBudget } from "./snapshot";
import { traverseImpact } from "./traverse";

export * from "./schema";
export { workspaceImpactMemberId } from "./scope";

type ImpactOptions = { signal?: AbortSignal };

function deadline(limits: ImpactLimits, caller?: AbortSignal): AbortSignal {
  const timer = AbortSignal.timeout(limits.timeMs);
  return caller ? AbortSignal.any([caller, timer]) : timer;
}

function emptySummary(workspaceId: string, limits: ImpactLimits): WorkspaceImpactSummary {
  return { version: WORKSPACE_IMPACT_VERSION, workspaceId, analysisId: null, context: null, input: null, members: [],
    items: [], evidence: [], coverage: [], limits, omittedItems: 0 };
}

function inputSummary(input: ImpactReplay): NonNullable<WorkspaceImpactSummary["input"]> {
  if (input.kind === "seeds") return { kind: "seeds", seedCount: input.seeds.length };
  if (input.kind === "commits") return input;
  const { base, source, diffHash, omittedChanges } = input;
  return { kind: "diff", base, source, diffHash, omittedChanges };
}

async function analyze(
  workspaceId: string, member: string, limits: ImpactLimits, signal: AbortSignal,
  prepare: (scope: Awaited<ReturnType<typeof loadImpactScope>>) => Promise<ImpactReplay>,
) {
  const coverage: ImpactCoverage[] = [];
  const budget = scanBudget(limits);
  const scope = await loadImpactScope(workspaceId, member, budget, coverage, signal);
  const input = ImpactReplaySchema.parse(await prepare(scope));
  signal.throwIfAborted();
  const reader = new EvidenceReader(signal);
  const direct = await directImpact(scope, input, limits, budget, reader, coverage, signal);
  const steps = direct.length ? await relationships(scope, limits, reader, coverage, signal) : [];
  if (!direct.length) {
    for (const stage of ["packages", "http", "relationships"] as const) {
      coverage.push({ stage, status: "not-scanned", code: "no-direct-scope-to-expand" });
    }
  }
  const graph = await traverseImpact(workspaceId, direct, steps, limits, signal, coverage);
  for (const { source, git, info } of scope.members) {
    signal.throwIfAborted();
    if (!source || !git) continue;
    info.revision.scannedContentHash = source.fileFingerprint();
    const head = info.revision.commit;
    if (!head) continue;
    const [tree, staged] = await Promise.all([git.tree(head), git.staged(head)]);
    if (tree && staged !== null) {
      info.revision.dirtyStatusHash = source.dirtyFingerprint(tree, head.length, staged);
      info.revision.dirty = info.revision.dirtyStatusHash !== null;
    } else {
      coverage.push({ stage: "scope", status: "unavailable", code: "checkout-dirty-comparison-unavailable", memberId: info.id });
    }
    if (await git.checkout() !== head) throw new OperationError("conflict", "A Workspace checkout changed HEAD during analysis.");
  }
  await Promise.all(scope.members.map(({ source }) => source?.verify()));
  if (input.kind !== "seeds" && scope.selected.info.revision.dirty) coverage.push({
    stage: "scope", status: "unavailable", code: "current-evidence-includes-dirty-content", memberId: scope.selected.info.id,
  });
  const members = scope.members.map(({ info }) => info);
  const snapshot = digest([
    scope.definitionFingerprint, scope.workspaceMapFingerprint, members,
    scope.members.map(({ source, wiki, metadata }) => [source?.fingerprint(), wiki?.fingerprint(), metadata?.fingerprint()]),
    graph.items, [...graph.evidence.values()], coverage,
  ]);
  const memberId = scope.selected.info.id;
  const analysisId = "ia_" + digest([WORKSPACE_IMPACT_VERSION, workspaceId, memberId, input, limits, snapshot]);
  const context = { version: WORKSPACE_IMPACT_VERSION, workspaceId, memberId, analysisId } as const;
  const artifact = { context, input, limits, snapshot };
  const result: WorkspaceImpactSummary = {
    ...emptySummary(workspaceId, limits), analysisId, context,
    input: inputSummary(input), members, coverage, omittedItems: graph.omittedNodes,
  };
  return { result, graph, artifact };
}

/** Run bounded potential-impact analysis using the explicit local Workspace registry entry. */
export async function summarizeWorkspaceImpact(raw: unknown, options: ImpactOptions = {}): Promise<WorkspaceImpactSummary> {
  const request = WorkspaceImpactRequestSchema.parse(raw);
  const limits = { ...DEFAULT_IMPACT_LIMITS, ...request.limits };
  const signal = deadline(limits, options.signal);
  try {
    signal.throwIfAborted();
    const analyzed = await analyze(request.workspaceId, request.member, limits, signal,
      (scope) => freezeInput(request.input, scope, limits));
    let summary = fitSummary(analyzed.result, analyzed.graph.items, analyzed.graph.evidence);
    signal.throwIfAborted();
    if (!summary.context) return summary;
    const issuedIds = [...summary.items, ...summary.evidence].map(({ id }) => id);
    if (!await writeImpactArtifact({ ...analyzed.artifact, issuedIds }, signal)) {
      analyzed.result.context = null;
      analyzed.result.coverage.push({ stage: "detail", status: "unavailable", code: "analysis-context-cache-unavailable" });
      summary = fitSummary(analyzed.result, analyzed.graph.items, analyzed.graph.evidence);
    }
    signal.throwIfAborted();
    return summary;
  } catch (error) {
    if (!signal.aborted) throw error;
    return {
      ...emptySummary(request.workspaceId, limits),
      coverage: [{ stage: "scope", status: options.signal?.aborted ? "not-scanned" : "truncated",
        code: options.signal?.aborted ? "analysis-cancelled" : "analysis-deadline" }],
    };
  }
}

/** Validate the original context and expand only item or evidence ids issued in its summary. */
export async function explainWorkspaceImpact(raw: unknown, options: ImpactOptions = {}): Promise<WorkspaceImpactDetail> {
  const request = WorkspaceImpactDetailRequestSchema.parse(raw);
  if (request.workspaceId !== request.context.workspaceId) throw new OperationError("bad-request", "The context belongs to a different Workspace.");
  const lookupSignal = options.signal ?? AbortSignal.timeout(DEFAULT_IMPACT_LIMITS.timeMs);
  const artifact = await readImpactArtifact(request.context, lookupSignal);
  const issued = new Set(artifact.issuedIds);
  if (request.ids.some((id) => !issued.has(id))) throw new OperationError("bad-request", "An impact id was not issued in this summary.");
  const signal = deadline(artifact.limits, options.signal);
  let current: Awaited<ReturnType<typeof analyze>>;
  try {
    current = await analyze(request.workspaceId, artifact.context.memberId, artifact.limits, signal, async () => artifact.input);
  } catch (error) {
    if (signal.aborted) throw new OperationError("conflict", "The impact context could not be validated before cancellation or the deadline.");
    if (!(error instanceof OperationError)) throw error;
    throw new OperationError("conflict", "Workspace impact evidence changed. Run a new summary.");
  }
  if (current.artifact.snapshot !== artifact.snapshot || current.artifact.context.analysisId !== artifact.context.analysisId) {
    throw new OperationError("conflict", "Workspace impact evidence changed. Run a new summary.");
  }
  const summary = fitSummary(current.result, current.graph.items, current.graph.evidence);
  const issuedItems = new Set(summary.items.map(({ id }) => id));
  const allItems = new Map(current.graph.items.map((item) => [item.id, item]));
  const issuedEvidence = new Set(summary.evidence.map(({ id }) => id));
  const ids = new Set<string>();
  const paths: WorkspaceImpactDetail["paths"] = [];
  for (const id of [...new Set(request.ids)].sort()) {
    const item = issuedItems.has(id) ? allItems.get(id) : undefined;
    if (item) for (const evidenceIds of variedPaths(item.paths, current.graph.evidence)) paths.push({ itemId: id, evidenceIds });
    else if (issuedEvidence.has(id)) ids.add(id);
    else throw new OperationError("bad-request", "An impact id was not issued in this summary.");
  }
  return fitDetail({
    version: WORKSPACE_IMPACT_VERSION, workspaceId: request.workspaceId, analysisId: request.context.analysisId,
    evidence: [], coverage: [], paths: [], omittedEvidence: 0, omittedPaths: 0,
  }, current.graph.evidence, ids, paths, artifact.limits);
}
