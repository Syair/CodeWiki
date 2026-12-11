import { OperationError } from "@/lib/outcome";
import { readImpactArtifact, writeImpactArtifact } from "./artifact";
import { directImpact, freezeInput } from "./direct";
import { EvidenceReader } from "./evidence";
import { relationships } from "./relationships";
import { fitDetail, fitSummary, variedPaths } from "./render";
import {
  DEFAULT_IMPACT_LIMITS, ImpactReplaySchema, MAX_IMPACT_TIME_MS, WORKSPACE_IMPACT_VERSION,
  WorkspaceImpactDetailRequestSchema, WorkspaceImpactLocalDetailRequestSchema, WorkspaceImpactLocalRequestSchema, WorkspaceImpactRequestSchema,
  type ImpactCoverage, type ImpactLimits, type ImpactReplay, type WorkspaceImpactDetail, type WorkspaceImpactSummary,
} from "./schema";
import { loadImpactScope, readImpactSaveLocation, type ImpactSaveLocation } from "./scope";
import { assertImpactDirectory, digest, scanBudget } from "./snapshot";
import { traverseImpact } from "./traverse";

export * from "./schema";
export { workspaceImpactMemberId } from "./scope";

type ImpactOptions = { signal?: AbortSignal };
type ImpactDetailOptions = ImpactOptions & { workspaceLocation?: string };
type SummaryTarget = { kind: "registry"; id: string } | { kind: "directory"; path: string };

function deadline(timeMs: number, caller?: AbortSignal): AbortSignal {
  const timer = AbortSignal.timeout(timeMs);
  return caller ? AbortSignal.any([caller, timer]) : timer;
}

function emptySummary(workspaceId: string | null, limits: ImpactLimits): WorkspaceImpactSummary {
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
  location?: ImpactSaveLocation,
  /** Carry each member's checkout token in the result; never in the snapshot digest. */
  checkoutTokens = false,
) {
  const coverage: ImpactCoverage[] = [];
  const budget = scanBudget(limits);
  const scope = await loadImpactScope(workspaceId, member, budget, coverage, signal, location);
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
  if (scope.saveDirectory) await assertImpactDirectory(scope.saveDirectory, signal);
  if (location) await assertImpactDirectory(location.directory, signal);
  if (input.kind !== "seeds" && scope.selected.info.revision.dirty) coverage.push({
    stage: "scope", status: "unavailable", code: "current-evidence-includes-dirty-content", memberId: scope.selected.info.id,
  });
  // The V1 projection, as every existing context was digested: no checkout token.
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
    input: inputSummary(input),
    members: checkoutTokens
      ? scope.members.map(({ info, checkoutToken }) => (checkoutToken ? { ...info, checkoutToken } : info))
      : members,
    coverage, omittedItems: graph.omittedNodes,
  };
  return { result, graph, artifact };
}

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
    let location: ImpactSaveLocation | undefined;
    let workspaceId: string;
    if (target.kind === "registry") {
      workspaceId = target.id;
    } else {
      location = await readImpactSaveLocation(target.path, signal);
      const id = WorkspaceImpactRequestSchema.shape.workspaceId.safeParse(location.definition.id);
      if (!id.success) throw new OperationError("conflict", "The Workspace definition has an invalid id.");
      workspaceId = id.data;
    }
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
  const interrupted = () => new OperationError("conflict", "The impact context could not be validated before cancellation or the deadline.");
  const artifact = await readImpactArtifact(request.context, lookupSignal).catch((error: unknown) => {
    if (lookupSignal.aborted) throw interrupted();
    throw error;
  });
  const issued = new Set(artifact.issuedIds);
  if (request.ids.some((id) => !issued.has(id))) throw new OperationError("bad-request", "An impact id was not issued in this summary.");
  const signal = deadline(artifact.limits.timeMs, lookupSignal);
  let current: Awaited<ReturnType<typeof analyze>>;
  try {
    const location = options.workspaceLocation === undefined ? undefined : await readImpactSaveLocation(options.workspaceLocation, signal);
    current = await analyze(workspaceId, artifact.context.memberId, artifact.limits, signal, async () => artifact.input, location);
  } catch (error) {
    if (signal.aborted) throw interrupted();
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
  const detail = fitDetail({
    version: WORKSPACE_IMPACT_VERSION, workspaceId, analysisId: request.context.analysisId,
    evidence: [], coverage: [], paths: [], omittedEvidence: 0, omittedPaths: 0,
  }, current.graph.evidence, ids, paths, artifact.limits);
  if (signal.aborted) throw interrupted();
  return detail;
}
