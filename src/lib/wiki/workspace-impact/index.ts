import { OperationError } from "@/lib/outcome";
import {
  analyze, deadline, emptySummary, interrupted, replayImpact, resolveImpactTarget,
  type ImpactDetailOptions, type ImpactOptions, type SummaryTarget,
} from "./analysis";
import { readImpactArtifact, writeImpactArtifact } from "./artifact";
import { freezeInput } from "./direct";
import { fitDetail, fitSummary, variedPaths } from "./render";
import {
  DEFAULT_IMPACT_LIMITS, MAX_IMPACT_TIME_MS, WORKSPACE_IMPACT_VERSION,
  WorkspaceImpactDetailRequestSchema, WorkspaceImpactLocalDetailRequestSchema, WorkspaceImpactLocalRequestSchema, WorkspaceImpactRequestSchema,
  type WorkspaceImpactDetail, type WorkspaceImpactSummary,
} from "./schema";

export * from "./schema";
export * from "./hint-schema";
export { expandWorkspaceImpact, hintWorkspaceImpact } from "./progressive";
export { selectImpactStrategy } from "./strategy";
export { workspaceImpactMemberId } from "./scope";

/** Run bounded potential-impact analysis using the explicit local Workspace registry entry. */
export async function summarizeWorkspaceImpact(raw: unknown, options: ImpactOptions = {}): Promise<WorkspaceImpactSummary> {
  const request = WorkspaceImpactRequestSchema.parse(raw);
  return summarize(request, options, { kind: "registry", id: request.workspaceId });
}

/** The headless caller chooses the save location; the registry still authorizes its members. */
export async function summarizeWorkspaceImpactAt(
  path: string, raw: unknown, options: ImpactOptions = {},
): Promise<WorkspaceImpactSummary> {
  return summarize(WorkspaceImpactLocalRequestSchema.parse(raw), options, { kind: "directory", path });
}

async function summarize(
  request: ReturnType<typeof WorkspaceImpactLocalRequestSchema.parse>, options: ImpactOptions, target: SummaryTarget,
): Promise<WorkspaceImpactSummary> {
  const limits = { ...DEFAULT_IMPACT_LIMITS, ...request.limits };
  const signal = deadline(limits.timeMs, options.signal);
  let knownId = target.kind === "registry" ? target.id : null;
  try {
    signal.throwIfAborted();
    const { workspaceId, location } = await resolveImpactTarget(target, signal);
    knownId = workspaceId;
    const analyzed = await analyze(workspaceId, request.member, limits, signal,
      (scope) => freezeInput(request.input, scope, limits), location, request.include?.includes("checkoutTokens") ?? false);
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
    const cancelled = options.signal?.aborted && signal.reason === options.signal.reason;
    return {
      ...emptySummary(knownId, limits),
      coverage: [{ stage: "scope", status: cancelled ? "not-scanned" : "truncated",
        code: cancelled ? "analysis-cancelled" : "analysis-deadline" }],
    };
  }
}

/** Validate the original context and expand only item or evidence ids issued in its summary. */
export async function explainWorkspaceImpact(raw: unknown, options: ImpactDetailOptions = {}): Promise<WorkspaceImpactDetail> {
  const request = options.workspaceLocation === undefined
    ? WorkspaceImpactDetailRequestSchema.parse(raw) : WorkspaceImpactLocalDetailRequestSchema.parse(raw);
  const workspaceId = "workspaceId" in request ? request.workspaceId : request.context.workspaceId;
  if (workspaceId !== request.context.workspaceId) throw new OperationError("bad-request", "The context belongs to a different Workspace.");
  const lookupSignal = deadline(MAX_IMPACT_TIME_MS, options.signal);
  const artifact = await readImpactArtifact(request.context, lookupSignal).catch((error: unknown) => {
    if (lookupSignal.aborted) throw interrupted();
    throw error;
  });
  const issued = new Set(artifact.issuedIds);
  if (request.ids.some((id) => !issued.has(id))) throw new OperationError("bad-request", "An impact id was not issued in this summary.");
  const signal = deadline(artifact.limits.timeMs, lookupSignal);
  const current = await replayImpact(artifact, signal, options.workspaceLocation);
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
  const detail = fitDetail({
    version: WORKSPACE_IMPACT_VERSION, workspaceId, analysisId: request.context.analysisId,
    evidence: [], coverage: [], paths: [], omittedEvidence: 0, omittedPaths: 0,
  }, current.graph.evidence, ids, paths, artifact.limits);
  if (signal.aborted) throw interrupted();
  return detail;
}
