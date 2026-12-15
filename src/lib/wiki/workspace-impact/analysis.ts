import { channel } from "node:diagnostics_channel";
import { OperationError } from "@/lib/outcome";
import { directImpact } from "./direct";
import { EvidenceReader } from "./evidence";
import { relationships } from "./relationships";
import {
  ImpactReplaySchema, WORKSPACE_IMPACT_VERSION, WorkspaceImpactRequestSchema,
  type ImpactArtifact, type ImpactCoverage, type ImpactLimits, type ImpactReplay, type WorkspaceImpactSummary,
} from "./schema";
import { loadImpactScope, readImpactSaveLocation, type ImpactSaveLocation } from "./scope";
import { assertImpactDirectory, digest, scanBudget } from "./snapshot";
import { traverseImpact } from "./traverse";

// Only the local study subscribes. Coordinates, source text and identifiers never leave the engine.
const work = channel("codewiki.workspace-impact.analysis");

export type ImpactOptions = { signal?: AbortSignal };
export type ImpactDetailOptions = ImpactOptions & { workspaceLocation?: string };
export type SummaryTarget = { kind: "registry"; id: string } | { kind: "directory"; path: string };

export function deadline(timeMs: number, caller?: AbortSignal): AbortSignal {
  const timer = AbortSignal.timeout(timeMs);
  return caller ? AbortSignal.any([caller, timer]) : timer;
}

export function emptySummary(workspaceId: string | null, limits: ImpactLimits): WorkspaceImpactSummary {
  return { version: WORKSPACE_IMPACT_VERSION, workspaceId, analysisId: null, context: null, input: null, members: [],
    items: [], evidence: [], coverage: [], limits, omittedItems: 0 };
}

export function inputSummary(input: ImpactReplay): NonNullable<WorkspaceImpactSummary["input"]> {
  if (input.kind === "seeds") return { kind: "seeds", seedCount: input.seeds.length };
  if (input.kind === "commits") return input;
  const { base, source, diffHash, omittedChanges } = input;
  return { kind: "diff", base, source, diffHash, omittedChanges };
}

export async function resolveImpactTarget(target: SummaryTarget, signal: AbortSignal) {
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
  return { workspaceId, location };
}

export async function analyze(
  workspaceId: string, member: string, limits: ImpactLimits, signal: AbortSignal,
  prepare: (scope: Awaited<ReturnType<typeof loadImpactScope>>) => Promise<ImpactReplay>,
  location?: ImpactSaveLocation,
  /** Carry each member's checkout token in the result; never in the snapshot digest. */
  checkoutTokens = false,
) {
  let start = performance.now();
  const stages: Record<string, number> = {};
  function mark(stage: string) {
    const now = performance.now();
    stages[stage] = now - start;
    start = now;
  }
  const coverage: ImpactCoverage[] = [];
  const budget = scanBudget(limits);
  const scope = await loadImpactScope(workspaceId, member, budget, coverage, signal, location);
  mark("scope");
  const input = ImpactReplaySchema.parse(await prepare(scope));
  signal.throwIfAborted();
  mark("input");
  const reader = new EvidenceReader(signal);
  const direct = await directImpact(scope, input, limits, budget, reader, coverage, signal);
  mark("direct");
  const packageGaps: ImpactCoverage[] = [];
  const steps = direct.length ? await relationships(scope, limits, reader, coverage, signal, mark, packageGaps) : [];
  mark("stored");
  if (!direct.length) {
    for (const stage of ["packages", "http", "relationships"] as const) {
      coverage.push({ stage, status: "not-scanned", code: "no-direct-scope-to-expand" });
    }
  }
  const graph = await traverseImpact(workspaceId, direct, steps, limits, signal, coverage);
  mark("traversal");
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
  if (work.hasSubscribers) {
    mark("verification");
    work.publish({
      stages, files: limits.scanFiles - budget.files, entries: limits.scanEntries - budget.entries,
      bytes: limits.scanBytes - budget.bytes, nodes: graph.items.length, edges: graph.examined,
      paths: graph.items.reduce((sum, item) => sum + item.paths.length, 0),
    });
  }
  return { result, graph, artifact, packageGaps };
}

export type ImpactAnalysis = Awaited<ReturnType<typeof analyze>>;

export function interrupted() {
  return new OperationError("conflict", "The impact context could not be validated before cancellation or the deadline.");
}

export async function replayImpact(
  artifact: ImpactArtifact, signal: AbortSignal, workspaceLocation?: string, retry = "summary",
) {
  const { workspaceId, memberId, version, analysisId } = artifact.context;
  if (analysisId !== "ia_" + digest([version, workspaceId, memberId, artifact.input, artifact.limits, artifact.snapshot])) {
    throw new OperationError("conflict", `Workspace impact evidence changed. Run a new ${retry}.`);
  }
  let current: Awaited<ReturnType<typeof analyze>>;
  try {
    const location = workspaceLocation === undefined ? undefined : await readImpactSaveLocation(workspaceLocation, signal);
    current = await analyze(workspaceId, artifact.context.memberId, artifact.limits, signal, async () => artifact.input, location);
  } catch (error) {
    if (signal.aborted) throw interrupted();
    if (!(error instanceof OperationError)) throw error;
    throw new OperationError("conflict", `Workspace impact evidence changed. Run a new ${retry}.`);
  }
  if (current.artifact.snapshot !== artifact.snapshot || current.artifact.context.analysisId !== artifact.context.analysisId) {
    throw new OperationError("conflict", `Workspace impact evidence changed. Run a new ${retry}.`);
  }
  if (signal.aborted) throw interrupted();
  return current;
}
