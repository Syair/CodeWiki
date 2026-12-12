/**
 * Batch runner for the outline-pass approve step. Drives many per-page
 * `generatePage` calls with bounded concurrency (the Agent capacity bound), pipes
 * per-page events into the OutlineState batch slot, and applies the
 * partial-failure-continue policy.
 *
 * The runner is fire-and-forget — callers spawn it from the /approve route
 * and immediately return; the PlanShell polls /state to see updates. The
 * controller's AbortSignal is the cancellation hook: aborting drops queued
 * pages and SIGTERMs in-flight agent children via generatePage's signal.
 */

import { readEnvFlag } from "@/lib/util/fail-closed-env";
import { createGenerationTiming } from "@/lib/wiki/generation/generation-timing";
import {
  generatePage,
  type DeferredGenerateResult,
  type GenerateResult,
  type GenerateExecutionResult,
  type GenerateExecutionOptions,
} from "@/lib/wiki/generation/generate-page";
import {
  appendBatchStdout,
  appendCategoryStdout,
  cancelledBatchPage,
  currentRunId,
  getAbortController,
  getState,
  patchBatchPage,
  patchState,
  setError,
  transitionPhase,
  type BatchPageState,
} from "./outline-state";
import {
  prepare,
  type PreparedPage,
  type ResolvedAnchor,
  type WikiTransaction,
} from "@/lib/wiki/publication/publication";
import type { Agent } from "@/lib/agents/agent";
import { isCancellation } from "@/lib/agents/cancellation";
import { configuredAgentCapacity } from "@/lib/agents/capacity";
import type { CallerAuthority } from "@/lib/wiki/publication/caller-authority";
import type { ProjectAgentTelemetry } from "./agent-telemetry";
import { categorizationOutcome, runCategorization } from "@/lib/wiki/categories/categorize-run";
import { loadPageDocs } from "@/lib/wiki/store/wiki-pages";
import { pendingChartsOf } from "@/lib/wiki/feature-map/brief";
import { loadFeatureMap } from "@/lib/wiki/feature-map/load";
import {
  bindPublished,
  pageRevision,
  readBindingExpectation,
  type BindingTarget,
} from "@/lib/wiki/map-integrator/binding";
import { bindingId } from "@/lib/wiki/map-integrator/binding-store";
import { joinPage } from "@/lib/wiki/page/frontmatter";
import { buildRoutingMap, pageInputsFromDisk } from "@/lib/wiki/store/routing-map";
import { unwrapUnresolvedTitleOnlyCrossLinks } from "@/lib/wiki/store/crosslinks";
import {
  commitWikiBatch,
  type CommitWikiBatch,
  type WikiBatchMemberResult,
} from "@/lib/wiki/publication/batch-commit";
import {
  persistPlanningThroughput,
  recordPlanningThroughput,
} from "./planning-throughput-service";
import {
  generatePageGroup,
  planGenerationGroups,
  type GroupedGenerationResult,
} from "./grouped-generation";
import { transitionProposals } from "./proposal-backlog";
import type { ProposalTransition } from "./proposal-status";

/**
 * Batch tasks in flight. The same bound as the project's Agent capacity pool:
 * a larger batch cap would only queue inside the pool, and a smaller one would
 * silently ignore `CODEWIKI_AGENT_CONCURRENCY`.
 */
export const batchConcurrency = configuredAgentCapacity;

/** The generation call, injectable so the runner's concurrency + partial-failure
 *  logic is unit-testable without a real Agent, filesystem, or MDX runtime. */
export type GenerateFn = (
  opts: GenerateExecutionOptions,
) => Promise<GenerateExecutionResult>;

/** The Categorization operation (COD-173), injectable for the same
 *  reason — the batch-completion hook is testable without a real Agent or
 *  filesystem. The whole operation, not the bare rollup: its HEAD precondition
 *  and role stamping hold for the first pass exactly as for the retry. */
export type CategorizeFn = typeof runCategorization;
export type GenerateGroupFn = typeof generatePageGroup;
export type UpdateBacklogStatusFn = typeof transitionProposals;

/**
 * Move one proposal through the proposal status machine (COD-171).
 *
 * The runner reports what it did — claimed, finished, failed — and the machine
 * decides whether that is legal from where the entry is. A refusal is logged,
 * never thrown and never forced: a proposal the runner does not own is one the
 * next revalidation pass will reconcile, and losing a batch to a bookkeeping
 * write would cost real Pages.
 */
async function moveBacklog(
  wikiDir: string,
  pageId: string,
  transition: ProposalTransition,
  update: UpdateBacklogStatusFn = transitionProposals,
): Promise<void> {
  try {
    const { refused } = await update(wikiDir, [pageId], transition);
    for (const refusal of refused) {
      if (refusal.reason === "unknown") continue; // not a backlog proposal
      console.warn(
        `[outline-batch] refused ${transition} on ${pageId} (${refusal.reason}` +
          `${refusal.status ? `, now ${refusal.status}` : ""})`,
      );
    }
  } catch (error) {
    console.error(`[outline-batch] failed to record ${transition}:`, error);
  }
}

type PublishedPage = Extract<GenerateResult, { ok: true }>;

/**
 * Reconcile title-only links only after the corresponding batch members have
 * landed. The map is built from those actual disk pages, so a failed same-batch
 * target is absent while existing and successful targets remain resolvable.
 * Fresh outline pages are rolled back if any read/rewrite fails; this prevents
 * the caller from marking a partially reconciled batch done. Both land through
 * the batch's own transaction, so its one rebuild covers them.
 */
async function reconcileBatchCrossLinks(
  projectPath: string,
  cwd: string,
  wikiDir: string,
  authority: CallerAuthority,
  deferred: readonly DeferredBatchPage[],
  context: {
    results: readonly WikiBatchMemberResult<PublishedPage>[];
    transaction: WikiTransaction;
  },
  /** Filled with the revision of each Page the reconciliation rewrote, by slug. */
  rewritten: Map<string, string>,
): Promise<void> {
  const { transaction } = context;
  const committed = context.results.flatMap((result, index) => {
    if (!result.ok || !result.changed) return [];
    const generated = result.value;
    const page = deferred[index]?.page;
    if (!page || !generated?.slug) return [];
    return [{ generated, page }];
  });

  try {
    // Construct this map only after every member has landed.  It therefore
    // contains every successful same-batch Page while excluding a member
    // that failed to land.  This is intentionally inside the try: a
    // malformed page or read error must trigger the fresh-page rollback too.
    const map = buildRoutingMap(await pageInputsFromDisk(wikiDir));
    const docs = await loadPageDocs(wikiDir);
    const rebinds: PreparedPage[] = [];
    const reports: Array<{ pageId: string; line: string }> = [];
    for (const { generated, page } of committed) {
      const doc = docs.find((candidate) => candidate.slug === generated.slug);
      if (!doc) {
        throw new Error(
          `Committed Page "${generated.slug}" could not be read for CrossLink reconciliation.`,
        );
      }
      const next = unwrapUnresolvedTitleOnlyCrossLinks(doc.body, map);
      if (next.removed > 0) {
        // Unwrapping a dangling link is a body edit like any other, so it is
        // accepted rather than written straight to disk.
        const accepted = await prepare({
          intent: { kind: "link-rebind" },
          source: joinPage(doc.data, next.body),
          // Read above, under the batch's lock.
          prior: doc.source,
          slug: doc.slug,
          cwd,
          wikiDir,
          authority,
        });
        if (accepted.ok) {
          rebinds.push(accepted.page);
        } else {
          // Report and move on. The rollback below deletes every Page of the
          // batch, which is the right answer for a corpus that could not be
          // read — but not for one Page whose unwrapped body failed the gate.
          // That Page keeps its dangling title-only link, which the reader
          // already renders as plain text, and the rest of the batch survives.
          appendBatchStdout(
            projectPath,
            page.id,
            `[crosslink reconciliation] left ${next.removed} dangling link${next.removed === 1 ? "" : "s"} in place: ${accepted.errors.join("; ")}\n`,
          );
          continue;
        }
      }
      reports.push({
        pageId: page.id,
        line: `[crosslink reconciliation] removed ${next.removed} dangling title-only link${next.removed === 1 ? "" : "s"}.\n`,
      });
    }
    for (const page of rebinds) transaction.write(page);
    await transaction.flush();
    for (const page of rebinds) {
      if (page.slug !== null) rewritten.set(page.slug, pageRevision(page.source));
    }
    for (const { pageId, line } of reports) appendBatchStdout(projectPath, pageId, line);
  } catch (error) {
    // Outline generation only creates fresh Pages. Remove every successful
    // write in this batch before reporting a hook failure; the batch's
    // rebuild then heals the map from the remaining source-of-truth pages.
    // Removal is best effort so the original reconciliation error remains
    // visible to the caller.
    let rollbackError: unknown = null;
    try {
      for (const { generated } of committed) transaction.delete(generated.slug);
      await transaction.flush();
    } catch (failure) {
      rollbackError = failure;
    }
    if (rollbackError !== null) {
      const detail = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
      throw new Error(
        `${error instanceof Error ? error.message : String(error)} Rollback also failed: ${detail}`,
      );
    }
    throw error;
  }
}

type RunOnePageOptions = {
  projectPath: string;
  page: BatchPageState;
  agent: Agent;
  cwd: string;
  wikiDir: string;
  authority: CallerAuthority;
  abortSignal: AbortSignal;
  generate: GenerateFn;
  initialOutput?: { source: string | null; complete: boolean };
  initialEvidence?: import("@/lib/wiki/generation/generation-evidence").GenerationEvidence;
  parentTimingId?: string;
  /** The group's shared Freshness anchor, when this Page came from one. */
  anchor?: ResolvedAnchor;
  deferPublish?: boolean;
  updateBacklogStatus?: UpdateBacklogStatusFn;
};

type DeferredBatchPage = {
  page: BatchPageState;
  prepared: DeferredGenerateResult;
};

async function runOnePage(
  opts: RunOnePageOptions,
): Promise<DeferredBatchPage[]> {
  const {
    projectPath,
    page,
    agent,
    cwd,
    wikiDir,
    authority,
    abortSignal,
    generate,
    initialOutput,
    anchor,
    deferPublish = false,
    updateBacklogStatus = transitionProposals,
  } = opts;
  patchBatchPage(projectPath, page.id, {
    status: "running",
    startedAt: new Date().toISOString(),
  });
  await moveBacklog(wikiDir, page.id, "start", updateBacklogStatus);

  try {
    const runState = getState(projectPath);
    const bootstrapRun = runState.scope?.kind === "bootstrap";
    const result = await generate({
      agent,
      topic: page.topic,
      type: page.type,
      purpose: page.purpose,
      planningBrief: page.planningBrief,
      candidateReferences: page.candidate_references,
      targetFiles: page.evidence?.targetFiles,
      initialEvidence: opts.initialEvidence,
      parentTimingId: opts.parentTimingId,
      cwd,
      wikiDir,
      authority,
      // COD-71: Area-detail pages carry an explicit forest parent (the Area
      // overview id) so they generate as its children. Ordinary outline pages
      // leave this undefined and auto-file by citation. Provenance is left at
      // its default ("outline") — the reviewed-creation contract for COD-71.
      parent: page.parent,
      // Bootstrap Area roots carry the full Louvain jurisdiction ledger. The
      // run scope and overview type gate this so ordinary overview/content
      // Pages never inherit mechanical Area references.
      areaFiles:
        bootstrapRun && page.type === "overview"
          ? page.area_files
          : undefined,
      knownPageTitles: getState(projectPath).batch.map((candidate) => candidate.title),
      stateChartRequests: page.stateCharts,
      initialOutput,
      anchor,
      deferPublish,
      abortSignal,
      onEvent: (event) => {
        switch (event.kind) {
          case "timing":
            appendBatchStdout(projectPath, page.id, `\n[timing: ${event.stage}${event.attempt === undefined ? "" : ` attempt=${event.attempt}`} ${event.durationMs}ms]\n`);
            break;
          case "agent-stdout":
          case "agent-stderr":
            appendBatchStdout(projectPath, page.id, event.data);
            break;
          case "phase":
            appendBatchStdout(
              projectPath,
              page.id,
              `\n[phase: ${event.phase}${event.code != null ? ` code=${event.code}` : ""}]\n`,
            );
            break;
          case "validation-error":
            recordPlanningThroughput(projectPath, { kind: "validation-retry" });
            appendBatchStdout(
              projectPath,
              page.id,
              `\n--- validation failed, attempt ${event.attempt} ---\n${event.errors.map((e) => `  ${e}`).join("\n")}\n`,
            );
            patchBatchPage(projectPath, page.id, {
              attempts: event.attempt + 1,
            });
            break;
          default:
            break;
        }
      },
    });

    if (result.ok && "publication" in result) {
      return [{ page, prepared: result }];
    } else if (result.ok) {
      patchBatchPage(projectPath, page.id, {
        status: "done",
        slug: result.slug,
        path: result.path,
        url: result.url,
        attempts: result.attempts,
        pageId: result.id,
        revision: result.revision,
        // A retry publishes a new Page: what an earlier attempt bound, or
        // failed to bind, says nothing about this one.
        binding: undefined,
        finishedAt: new Date().toISOString(),
      });
      await moveBacklog(wikiDir, page.id, "complete", updateBacklogStatus);
    } else if (result.phase === "cancelled") {
      // Cancellation isn't a failure of this page — the outer cancel
      // handler at the end of runBatch will sweep through and mark this
      // row cancelled. Skip writing a per-page generic failure here so we
      // don't race ahead with a noisier message.
      patchBatchPage(projectPath, page.id, {
        ...cancelledBatchPage(),
        attempts: result.attempts,
      });
    } else {
      patchBatchPage(projectPath, page.id, {
        status: "failed",
        error:
          result.message ??
          result.errors.join("; ") ??
          `Failed in phase ${result.phase}`,
        errors: result.errors,
        attempts: result.attempts,
        finishedAt: new Date().toISOString(),
      });
      await moveBacklog(wikiDir, page.id, "fail", updateBacklogStatus);
    }
  } catch (err) {
    patchBatchPage(projectPath, page.id, {
      status: "failed",
      error: err instanceof Error ? err.message : String(err),
      finishedAt: new Date().toISOString(),
    });
    await moveBacklog(wikiDir, page.id, "fail", updateBacklogStatus);
  }
  return [];
}

export type StartBatchOptions = {
  projectPath: string;
  agent: Agent;
  cwd: string;
  wikiDir: string;
  /**
   * Who every write of the batch acts for, named by the transport
   * that approved it: the web app's Planning flow runs a batch only after a
   * person approved its Pages, so it passes `human`.
   */
  authority: CallerAuthority;
  /** Generation call; defaults to the real `generatePage`. Injected in tests. */
  generate?: GenerateFn;
  /** Category reconciliation call; defaults to `runCategorization`. */
  categorize?: CategorizeFn;
  /** Opt-in pilot. Ordinary generation stays single-Page when false/omitted. */
  groupedGeneration?: boolean;
  /** Grouped Agent invocation seam for isolated tests. */
  generateGroup?: GenerateGroupFn;
  /** Two-phase Wiki publication seam; injected by operation-count tests. */
  commitBatch?: CommitWikiBatch;
  /** Proposal backlog persistence seam; injected by call-count tests. */
  updateBacklogStatus?: UpdateBacklogStatusFn;
  /** The sink the resolved Agent reports through, so this run can claim it. */
  telemetry?: ProjectAgentTelemetry;
  /** Binding seam; defaults to the real `bindPublished`. */
  bind?: typeof bindPublished;
};

/**
 * Before a batch generates: record what its bindings will expect of the
 * wiki, and hand each State chart a Feature is waiting for to the first row
 * written for that Feature. Does nothing for a batch that names no Feature.
 */
async function prepareFeatureBinding(projectPath: string, wikiDir: string): Promise<void> {
  const rows = getState(projectPath).batch.filter(
    (page) => page.status === "queued" && (page.features?.length ?? 0) > 0,
  );
  if (rows.length === 0) return;
  // Direct Feature proposals already captured the map the reader reviewed.
  // A map change during generation must leave a retryable refusal.
  if (!getState(projectPath).featureBinding) {
    patchState(projectPath, { featureBinding: await readBindingExpectation(wikiDir) });
  }

  const load = await loadFeatureMap(wikiDir).catch(() => null);
  if (load?.status !== "ok") return;
  const asked = new Set<string>();
  for (const row of rows) {
    // A row a person retries keeps the charts it was first asked for.
    if (row.stateCharts) continue;
    const charts = (row.features ?? []).flatMap((featureId) => {
      const feature = load.map.features.find((entry) => entry.featureId === featureId);
      return feature ? pendingChartsOf(feature) : [];
    });
    const mine = charts.filter((chart) => !asked.has(chart.chartId));
    for (const chart of mine) asked.add(chart.chartId);
    if (mine.length > 0) patchBatchPage(projectPath, row.id, { stateCharts: mine });
  }
}

/**
 * Bind the published rows among `rowIds` to the Features they were written
 * for, in one Feature map write. Only a row that is done and not yet bound
 * is a target, and whether its Page is really there is the binding's own
 * question: it reads the wiki, and takes neither this row's status nor a
 * function's return as the answer.
 *
 * A binding that is refused is reported on its row and recorded for a retry.
 * It never fails the batch and never removes a Page.
 */
async function bindPublishedRows(input: {
  projectPath: string;
  cwd: string;
  wikiDir: string;
  authority: CallerAuthority;
  rowIds: readonly string[];
  bind?: typeof bindPublished;
}): Promise<void> {
  const { projectPath, cwd, wikiDir, authority, bind = bindPublished } = input;
  const state = getState(projectPath);
  const rows = state.batch.filter(
    (page) =>
      input.rowIds.includes(page.id) &&
      page.status === "done" &&
      page.slug !== undefined &&
      page.binding === undefined &&
      (page.features?.length ?? 0) > 0,
  );
  if (rows.length === 0) return;

  const targets = rows.flatMap((row) =>
    (row.features ?? []).map(
      (featureId): BindingTarget => ({
        featureId,
        slug: row.slug!,
        ...(row.pageId ? { pageId: row.pageId } : {}),
        ...(row.revision ? { revision: row.revision } : {}),
        linkPage: true,
      }),
    ),
  );
  try {
    const expectation = state.featureBinding ?? (await readBindingExpectation(wikiDir));
    const result = await bind({ cwd, wikiDir, authority, expectation, targets });
    for (const row of rows) {
      const refused = result.outcomes.flatMap((outcome) =>
        outcome.target.slug === row.slug && outcome.state === "refused" ? [outcome] : [],
      );
      patchBatchPage(projectPath, row.id, {
        binding:
          refused.length === 0
            ? { state: "bound" }
            : {
                state: "failed",
                message: [...new Set(refused.map((outcome) => outcome.message))].join(" "),
                retry: refused.map((outcome) => bindingId(outcome.target)),
              },
      });
    }
    // The run wrote the map, so what it expects next is the map it left.
    if (result.mapRevision !== null && result.outcomes.some((outcome) => outcome.state === "bound")) {
      patchState(projectPath, {
        featureBinding: { projectId: expectation.projectId, mapRevision: result.mapRevision },
      });
    }
  } catch (err) {
    const message = `The Feature map was not updated: ${err instanceof Error ? err.message : String(err)}`;
    for (const row of rows) {
      patchBatchPage(projectPath, row.id, { binding: { state: "failed", message, retry: [] } });
    }
  }
}

async function runGroupedPages(input: {
  projectPath: string;
  pages: BatchPageState[];
  agent: Agent;
  cwd: string;
  wikiDir: string;
  authority: CallerAuthority;
  signal: AbortSignal;
  generate: GenerateFn;
  generateGroup: GenerateGroupFn;
  parentTimingId?: string;
  updateBacklogStatus: UpdateBacklogStatusFn;
}): Promise<DeferredBatchPage[]> {
  const {
    projectPath,
    pages,
    agent,
    cwd,
    wikiDir,
    authority,
    signal,
    generate,
    generateGroup,
    updateBacklogStatus,
  } = input;
  const deferred: DeferredBatchPage[] = [];
  for (const page of pages) {
    patchBatchPage(projectPath, page.id, {
      status: "running",
      startedAt: new Date().toISOString(),
    });
  }

  let grouped: GroupedGenerationResult;
  try {
    grouped = await generateGroup({
      parentTimingId: input.parentTimingId,
      pages,
      agent,
      cwd,
      wikiDir,
      authority,
      signal,
      onChunk: (chunk) => {
        for (const page of pages) appendBatchStdout(projectPath, page.id, chunk);
      },
    });
    recordPlanningThroughput(projectPath, {
      kind: "grouped-generation",
      pages: pages.length,
    });
  } catch (error) {
    if (isCancellation(error, signal)) {
      for (const page of pages) patchBatchPage(projectPath, page.id, cancelledBatchPage());
      return deferred;
    }
    // A failed grouped call degrades to the established single-Page lane.
    for (const page of pages) {
      deferred.push(
        ...(await runOnePage({
          projectPath,
          page,
          agent,
          cwd,
          wikiDir,
          authority,
          abortSignal: signal,
          generate,
          deferPublish: true,
          parentTimingId: input.parentTimingId,
          updateBacklogStatus,
        })),
      );
    }
    return deferred;
  }

  for (const page of pages) {
    const output = grouped.outputs.find((candidate) => candidate.pageId === page.id) ?? {
      pageId: page.id,
      source: null,
      complete: false,
    };
    deferred.push(...(await runOnePage({
      projectPath,
      page,
      agent,
      cwd,
      wikiDir,
      authority,
      abortSignal: signal,
      generate,
      deferPublish: true,
      initialOutput: { source: output.source, complete: output.complete },
      initialEvidence: output.evidence,
      parentTimingId: grouped.timingId ?? input.parentTimingId,
      anchor: grouped.anchor,
      updateBacklogStatus,
    })));
  }
  return deferred;
}

/**
 * Kick off the batch in the background. Caller must have already populated
 * state.batch with queued entries and called transitionPhase("batching").
 * Resolves when the entire batch reaches a terminal phase ("summary").
 */
export async function runBatch(opts: StartBatchOptions): Promise<void> {
  const runId = currentRunId(opts.projectPath);
  const signal = getAbortController(opts.projectPath)?.signal;
  const timing = createGenerationTiming({
    wikiDir: opts.wikiDir, agent: opts.agent, kind: "batch",
    onTiming: event => {
      if (currentRunId(opts.projectPath) === runId) {
        appendCategoryStdout(opts.projectPath, `\n[timing: ${event.stage} ${event.durationMs}ms]\n`);
      }
    },
  });
  let completed = false;
  try {
    await runBatchEngine(opts, timing);
    const state = getState(opts.projectPath);
    completed = currentRunId(opts.projectPath) === runId && state.phase !== "error"
      && !state.categoryError && !state.batch.some((page) => page.status === "failed");
  } finally {
    await timing.finish(signal?.aborted || currentRunId(opts.projectPath) !== runId ? "cancelled" : completed ? "completed" : "failed");
  }
}

async function runBatchEngine(
  opts: StartBatchOptions,
  timing: ReturnType<typeof createGenerationTiming>,
): Promise<void> {
  const {
    projectPath,
    agent,
    cwd,
    wikiDir,
    authority,
    generate = generatePage,
    categorize = runCategorization,
    groupedGeneration = readEnvFlag(
      "CODEWIKI_GROUPED_GENERATION",
      process.env.CODEWIKI_GROUPED_GENERATION,
      false,
    ),
    generateGroup = generatePageGroup,
    commitBatch = commitWikiBatch,
    updateBacklogStatus = transitionProposals,
  } = opts;
  const controller = getAbortController(projectPath);
  if (!controller) throw new Error("No abort controller for batch run");
  const signal = controller.signal;

  /**
   * Does this runner still own the project's run? Background runners address
   * state by `projectPath` alone, so a cancelled batch that is still draining
   * its SIGTERMed children can land its terminal bookkeeping on a *newer* run's
   * state — and `surveying → summary` is a legal edge, while `summary →
   * outlining` is not, so the new run wedges permanently. `runId` is the per-run
   * token (`outline-state`): both minting a controller and resetting the store
   * stamp a new one, so a changed id means this runner has been superseded and
   * must stop writing. Cancelling *this* run only aborts the signal, leaving the
   * id intact — so the sweep and tail transition below still run for it.
   * `runOutlinePipeline` gates on the same token.
   */
  const runId = currentRunId(projectPath);
  const stillOurs = () => currentRunId(projectPath) === runId;

  // The Agent arrives capacity-limited and metered from resolution (COD-172);
  // per-page invokes label themselves `generation`, so the sink buckets their
  // cost without this pump supplying a fallback stage.
  opts.telemetry?.ownedBy(runId);

  await prepareFeatureBinding(projectPath, wikiDir);

  const state = getState(projectPath);
  const queuedPages = state.batch.filter((page) => page.status === "queued");
  const planned = groupedGeneration
    ? planGenerationGroups(queuedPages)
    : { groups: [], singles: queuedPages };
  const work = [
    ...planned.groups.map((group) => ({ kind: "group" as const, ids: group.pages.map((page) => page.id) })),
    ...planned.singles.map((page) => ({ kind: "single" as const, ids: [page.id] })),
  ];

  let cursor = 0;
  const inFlight: Set<Promise<DeferredBatchPage[]>> = new Set();
  const deferred: DeferredBatchPage[] = [];

  const launchNext = (): boolean => {
    if (signal.aborted) return false;
    if (cursor >= work.length) return false;
    const item = work[cursor++];
    const current = getState(projectPath);
    const pages = item.ids
      .map((id) => current.batch.find((page) => page.id === id))
      .filter((page): page is BatchPageState => Boolean(page && page.status === "queued"));
    if (pages.length === 0) return launchNext();
    const task = item.kind === "group" && pages.length >= 2
      ? runGroupedPages({
          projectPath,
          pages,
          agent,
          cwd,
          wikiDir,
          authority,
          signal,
          generate,
          generateGroup,
          parentTimingId: timing.id,
          updateBacklogStatus,
        })
      : runOnePage({
          projectPath,
          page: pages[0],
          agent,
          cwd,
          wikiDir,
          authority,
          abortSignal: signal,
          generate,
          deferPublish: true,
          parentTimingId: timing.id,
          updateBacklogStatus,
        });
    const p = task
      .then((prepared) => {
        deferred.push(...prepared);
        return prepared;
      })
      .finally(() => {
        inFlight.delete(p);
      });
    inFlight.add(p);
    return true;
  };

  // Prime the pump. The bound is read once so a mid-run env change cannot
  // resize a batch that is already scheduling.
  const concurrency = batchConcurrency();
  for (let i = 0; i < concurrency; i++) {
    if (!launchNext()) break;
  }

  while (inFlight.size > 0) {
    await Promise.race(inFlight);
    while (inFlight.size < concurrency) {
      if (!launchNext()) break;
    }
  }

  if (deferred.length > 0 && stillOurs()) {
    // Cancellation stops queued/in-flight Agent work, but candidates that
    // already completed validation still publish — the same preserve-completed
    // policy the batch had when each Page wrote immediately.
    // Agent calls finish out of order; disk publication follows approved batch
    // order so slug suffixes and routing-map diffs stay deterministic.
    const rewritten = new Map<string, string>();
    const pageOrder = new Map(
      getState(projectPath).batch.map((page, index) => [page.id, index]),
    );
    deferred.sort(
      (a, b) =>
        (pageOrder.get(a.page.id) ?? Number.MAX_SAFE_INTEGER) -
        (pageOrder.get(b.page.id) ?? Number.MAX_SAFE_INTEGER),
    );
    const committed = await timing.measure("batch-commit", () => commitBatch(
      wikiDir,
      deferred.map(({ prepared }) => prepared.publication),
      {
        keepPending: true,
        afterMembers: (context) =>
          reconcileBatchCrossLinks(projectPath, cwd, wikiDir, authority, deferred, context, rewritten),
      },
    ));
    if (!committed.ok) {
      const reason =
        committed.reason === "busy"
          ? "Wiki is busy; no generated Pages were published."
          : `Wiki batch reconciliation failed (${committed.reason}): ${
              committed.error instanceof Error
                ? committed.error.message
                : String(committed.error)
            }`;
      for (const { page } of deferred) {
        patchBatchPage(projectPath, page.id, {
          status: "failed",
          error: reason,
          finishedAt: new Date().toISOString(),
        });
        await moveBacklog(wikiDir, page.id, "fail", updateBacklogStatus);
      }
    } else {
      for (let index = 0; index < deferred.length; index++) {
        const { page } = deferred[index];
        const result = committed.results[index];
        if (!result.ok) {
          patchBatchPage(projectPath, page.id, {
            status: "failed",
            error:
              result.error instanceof Error
                ? result.error.message
                : String(result.error),
            finishedAt: new Date().toISOString(),
          });
          await moveBacklog(wikiDir, page.id, "fail", updateBacklogStatus);
          continue;
        }
        const generated = result.value;
        patchBatchPage(projectPath, page.id, {
          status: "done",
          slug: generated.slug,
          path: generated.path,
          url: generated.url,
          attempts: generated.attempts,
          pageId: generated.id,
          // Reconciliation may have rewritten the Page after its member wrote it.
          revision: rewritten.get(generated.slug) ?? generated.revision,
          finishedAt: new Date().toISOString(),
        });
        await moveBacklog(wikiDir, page.id, "complete", updateBacklogStatus);
      }
    }
  }

  // Binding comes last: the batch is published and its CrossLinks are
  // reconciled, so the rows marked done are the Pages the batch kept. A batch
  // whose reconciliation failed deleted its Pages and marked every row
  // failed, and binds nothing.
  if (stillOurs()) {
    await bindPublishedRows({
      projectPath,
      cwd,
      wikiDir,
      authority,
      rowIds: getState(projectPath).batch.map((page) => page.id),
      bind: opts.bind,
    });
  }

  // A superseded runner stops here: everything below writes run-level state,
  // and the run it describes is no longer the one the store holds.
  if (!stillOurs()) return;

  // Cancellation: mark queued/running as failed-cancelled. In-flight agent
  // children are already SIGTERMed by generatePage via the shared signal.
  if (signal.aborted) {
    const s = getState(projectPath);
    for (const p of s.batch) {
      if (p.status === "queued" || p.status === "running") {
        patchBatchPage(projectPath, p.id, cancelledBatchPage());
      }
    }
  }

  // Category tier: reconcile after bootstrap and after any batch
  // that can introduce a root Page. A failed pass leaves the new Pages
  // *un-shelved*, which is "never a broken state" — so it is
  // reported on the Summary next to the Pages that did land, not turned into a
  // run failure that hides them (see the categoryError branch below).
  let categoryLanding: string | undefined;
  let categoryFailure: string | null = null;
  const afterBatch = getState(projectPath);
  const createdPotentialRoot = afterBatch.batch.some(
    (page) => page.status === "done" && page.parent === undefined,
  );
  const shouldReconcileCategories =
    afterBatch.scope?.kind === "bootstrap" || createdPotentialRoot;
  if (shouldReconcileCategories && !signal.aborted) {
    transitionPhase(projectPath, "categorizing");
    try {
      const run = await timing.measure("categorize", () => categorize({
        wikiDir,
        agent,
        cwd,
        authority,
        signal,
        onChunk: (chunk) => {
          if (stillOurs()) appendCategoryStdout(projectPath, chunk);
        },
      }));
      if (!signal.aborted) {
        // category-service owns the one routing-map rebuild for its writes.
        const outcome = categorizationOutcome(run);
        if (outcome.ok) categoryLanding = outcome.landing;
        else categoryFailure = outcome.error;
      }
    } catch (err) {
      if (!signal.aborted) {
        categoryFailure = err instanceof Error ? err.message : String(err);
      }
    }
  }

  // Pick a done-landing slug: a freshly-created Category shelf if we made one,
  // else any page that produced an overview, else the alphabetically-first
  // generated page. Used by the Summary "Back to wiki" CTA.
  const final = getState(projectPath);
  const done = final.batch.filter((p) => p.status === "done");

  // Nothing published *and* the pass failed ⇒ the run really did fail, and
  // there is no Summary worth showing.
  if (categoryFailure && done.length === 0) {
    setError(
      projectPath,
      `Page generation completed, but Category reconciliation failed: ${categoryFailure}`,
    );
    await persistPlanningThroughput({ projectPath, wikiDir, context: "outline-batch" });
    return;
  }

  const overview = done.find((p) => p.type === "overview");
  const fallback = [...done].sort((a, b) => (a.slug ?? "").localeCompare(b.slug ?? ""))[0];
  const landing = categoryLanding ?? overview?.slug ?? fallback?.slug;

  patchState(projectPath, {
    doneRedirectSlug: landing,
    // Set when the Pages landed but their shelving didn't; cleared on a run
    // whose pass succeeded or was skipped, so it always describes *this* batch.
    categoryError: categoryFailure ?? undefined,
  });
  transitionPhase(projectPath, "summary");
  // An aborted batch names its own terminal status instead of leaving it to
  // inference. `inferPlanningRunStatus` only reads "cancelled" out of a batch
  // in which *every* page is marked cancelled, so a cancel that
  // caught a partly-landed batch would close the run out as "completed" — over
  // the `cancelled` the lifecycle already recorded for this same runId.
  await persistPlanningThroughput({
    projectPath,
    wikiDir,
    ...(signal.aborted ? { status: "cancelled" as const } : {}),
    context: "outline-batch",
  });
}

/**
 * A recorded binding was retried and held: clear it from the row that shows
 * it, and call the row bound once none of its bindings is left to retry.
 */
export function settleRowBinding(projectPath: string, bindingId: string): void {
  for (const row of getState(projectPath).batch) {
    if (row.binding?.state !== "failed" || !row.binding.retry.includes(bindingId)) continue;
    const retry = row.binding.retry.filter((id) => id !== bindingId);
    patchBatchPage(projectPath, row.id, {
      binding: retry.length === 0 ? { state: "bound" } : { ...row.binding, retry },
    });
  }
}

/**
 * Re-run a single failed page in place. Used by the Summary view's
 * "Retry just this one" button.
 */
export async function retryOnePage(opts: {
  projectPath: string;
  pageId: string;
  agent: Agent;
  cwd: string;
  wikiDir: string;
  /** Who the retried Page's writes act for, as for the batch. */
  authority: CallerAuthority;
  generate?: GenerateFn;
  /** Binding seam; defaults to the real `bindPublished`. */
  bind?: typeof bindPublished;
}): Promise<void> {
  const { projectPath, pageId, agent, cwd, wikiDir, authority, generate = generatePage } = opts;
  const controller = getAbortController(projectPath);
  if (!controller) throw new Error("No abort controller for retry");
  const state = getState(projectPath);
  const page = state.batch.find((p) => p.id === pageId);
  if (!page) throw new Error(`Batch page "${pageId}" not found`);

  patchBatchPage(projectPath, pageId, {
    status: "running",
    error: undefined,
    errors: undefined,
    stdout: "",
    startedAt: new Date().toISOString(),
    finishedAt: undefined,
  });
  // Phase remains "summary" — the failed-row transitions back to running
  // visually without leaving /wiki/plan.
  await runOnePage({
    projectPath,
    page: { ...page, status: "running" },
    agent,
    cwd,
    wikiDir,
    authority,
    abortSignal: controller.signal,
    generate,
  });
  // A single-Page retry goes through no batch reconciliation, so no batch
  // event will bind it. The binding runs here, and reads the wiki to find out
  // whether this retry really published the Page.
  await bindPublishedRows({ projectPath, cwd, wikiDir, authority, rowIds: [pageId], bind: opts.bind });
  await persistPlanningThroughput({ projectPath, wikiDir, context: "outline-batch" });
}
