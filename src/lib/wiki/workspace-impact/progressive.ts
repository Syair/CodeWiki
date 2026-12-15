import { setImmediate as nextTurn } from "node:timers/promises";
import { OperationError } from "@/lib/outcome";
import {
  analyze, deadline, inputSummary, interrupted, replayImpact, resolveImpactTarget,
  type ImpactDetailOptions, type SummaryTarget,
} from "./analysis";
import { readHintArtifact, writeHintArtifact } from "./artifact";
import { freezeInput } from "./direct";
import { fitExpansion } from "./expand";
import { emptyHint, fitHint, hintAlias, scopeHint, wireBytes } from "./hint";
import {
  DEFAULT_HINT_BYTES, HintArtifactSchema, ImpactExpandRequestSchema, ImpactHintRequestSchema,
  LocalImpactExpandRequestSchema, LocalImpactHintRequestSchema,
  type HintProjection, type ImpactExpansion, type ImpactHint, type ImpactHintRequest,
} from "./hint-schema";
import { DEFAULT_IMPACT_LIMITS, MAX_IMPACT_TIME_MS, type ImpactCoverage, type ImpactLimits } from "./schema";
import { loadImpactScope, wikiPathInCheckout } from "./scope";
import { safePath, scanBudget } from "./snapshot";
import { selectImpactStrategy } from "./strategy";

/** An advisory route still validates the caller's scope and input. It reads no
 * consumer sources, traverses no relationships and issues no evidence. */
async function advice(
  request: ImpactHintRequest, projection: HintProjection, limits: ImpactLimits, signal: AbortSignal,
  { workspaceId, location }: Awaited<ReturnType<typeof resolveImpactTarget>>,
) {
  const hint = emptyHint(projection.decision, "analysis-skipped");
  const coverage: ImpactCoverage[] = [...hint.gaps];
  const scope = await loadImpactScope(workspaceId, request.member, scanBudget(limits), coverage, signal, location);
  const input = await freezeInput(request.input, scope, limits);
  const paths = input.kind === "seeds" ? input.seeds.flatMap(s => s.kind === "feature" ? [] : [s.path])
    : input.kind === "diff" ? input.changes.flatMap(c => c.oldPath ? [c.path, c.oldPath] : [c.path]) : [];
  const { source, info } = scope.selected;
  const wiki = wikiPathInCheckout(scope.selected);
  for (const path of paths) {
    if ((wiki && (path === wiki || path.startsWith(wiki + "/"))) ||
      (source && (await safePath(source.root, path, signal)).kind === "unsafe")) {
      throw new OperationError("bad-request", "An impact path is unsafe or names the member's wiki.");
    }
  }
  scopeHint(hint, scope.members.map(m => m.info), info.id, coverage);
  hint.basis = inputSummary(input);
  hint.next.search = paths.slice(0, 3);
  if (hint.selected === "full") hint.next.verify.unshift("request-v1-summary");
  if (projection.event) hint.next.verify.unshift("topic-payload-subscribers-and-storage-keys");
  signal.throwIfAborted();
  return wireBytes(hint) <= projection.budget.maxResponseBytes ? hint
    : emptyHint(projection.decision, "safety-metadata-overflow", true);
}

export async function hintWorkspaceImpact(raw: unknown, options: ImpactDetailOptions = {}): Promise<ImpactHint> {
  const request: ImpactHintRequest & { workspaceId?: string } = options.workspaceLocation === undefined
    ? ImpactHintRequestSchema.parse(raw) : LocalImpactHintRequestSchema.parse(raw);
  const target: SummaryTarget = request.workspaceId !== undefined
    ? { kind: "registry", id: request.workspaceId } : { kind: "directory", path: options.workspaceLocation! };
  const limits = { ...DEFAULT_IMPACT_LIMITS, ...request.limits };
  const signal = deadline(limits.timeMs, options.signal);
  const decision = selectImpactStrategy(request.mode, request.signals, limits.timeMs);
  const projection = HintArtifactSchema.shape.projection.parse({
    decision, event: request.signals?.risk === "event",
    budget: { maxCandidates: request.budget?.maxCandidates ?? 8, maxResponseBytes: request.budget?.maxResponseBytes ?? DEFAULT_HINT_BYTES },
  });
  try {
    signal.throwIfAborted();
    const resolved = await resolveImpactTarget(target, signal);
    if (decision.selected !== "hint") return await advice(request, projection, limits, signal, resolved);
    const analysis = await analyze(resolved.workspaceId, request.member, limits, signal,
      scope => freezeInput(request.input, scope, limits), resolved.location);
    const { hint, issuedIds } = fitHint(analysis, projection);
    await nextTurn(undefined, { signal });
    if (hint.context && !await writeHintArtifact({ ...analysis.artifact, projection, issuedIds }, signal)) {
      return fitHint(analysis, projection, false).hint;
    }
    signal.throwIfAborted();
    return hint;
  } catch (error) {
    if (!signal.aborted) throw error;
    const cancelled = options.signal?.aborted && signal.reason === options.signal.reason;
    return emptyHint(decision, cancelled ? "analysis-cancelled" : "analysis-deadline");
  }
}

export async function expandWorkspaceImpact(raw: unknown, options: ImpactDetailOptions = {}): Promise<ImpactExpansion> {
  const request = options.workspaceLocation === undefined
    ? ImpactExpandRequestSchema.parse(raw) : LocalImpactExpandRequestSchema.parse(raw);
  const { context } = request;
  if ("workspaceId" in request && request.workspaceId !== context.workspaceId) {
    throw new OperationError("bad-request", "The context belongs to a different Workspace.");
  }
  let signal = deadline(request.timeMs ?? MAX_IMPACT_TIME_MS, options.signal);
  try {
    const artifact = await readHintArtifact(context, signal);
    const issued = new Map(artifact.issuedIds.map(id => [hintAlias(context, id), id]));
    if (request.ids.some(id => !issued.has(id))) {
      throw new OperationError("bad-request", "A candidate was not issued in this hint.");
    }
    signal = deadline(artifact.limits.timeMs, signal);
    const current = await replayImpact(artifact, signal, options.workspaceLocation, "hint");
    const { hint, issuedIds } = fitHint(current, artifact.projection);
    if (hint.context?.id !== context.id || issued.size !== issuedIds.length || issued.size !== artifact.issuedIds.length ||
      issuedIds.some((id, i) => id !== artifact.issuedIds[i])) {
      throw new OperationError("conflict", "The issued candidates changed. Run a new hint.");
    }
    const items = new Map(current.graph.items.map(item => [item.id, item]));
    const selected = new Map(request.ids.map(id => [id, items.get(issued.get(id)!)!]));
    const result = fitExpansion(current, hint, selected, request);
    await nextTurn(undefined, { signal });
    return result;
  } catch (error) {
    if (signal.aborted) throw interrupted();
    throw error;
  }
}
