/**
 * Batch runner for the outline-pass approve step. Drives many per-page
 * `generatePage` calls with bounded concurrency (the Agent capacity bound, per ADR-0007), pipes
 * per-page events into the OutlineState batch slot, and applies the
 * partial-failure-continue policy from ADR-0011.
 *
 * The runner is fire-and-forget — callers spawn it from the /approve route
 * and immediately return; the PlanShell polls /state to see updates. The
 * controller's AbortSignal is the cancellation hook: aborting drops queued
 * pages and SIGTERMs in-flight agent children via generatePage's signal.
 */

import { createGenerationTiming } from "@/lib/wiki/generate/generation-timing";
import {
  generatePage,
  type DeferredGenerateResult,
  type GenerateResult,
  type GenerateExecutionResult,
  type GenerateExecutionOptions,
} from "@/lib/wiki/generate/generate-page";
import {
  appendBatchStdout,
  appendCategoryStdout,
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
  publish,
  type ResolvedAnchor,
} from "@/lib/wiki/publish/publication";
import type { Agent } from "@/lib/agents/agent";
import { configuredAgentCapacity } from "@/lib/agents/capacity";
import type { CallerAuthority } from "@/lib/wiki/publish/caller-authority";
import type { ProjectAgentTelemetry } from "@/lib/wiki/runtime/agent-telemetry";
import { rebalanceCategories } from "@/lib/wiki/coverage/category-service";
import { loadPageDocs } from "@/lib/wiki/page/wiki-pages";
import { joinPage } from "@/lib/drift/frontmatter";
import { deletePage } from "@/lib/wiki/page/write";
import {
  buildRoutingMap,
  pageInputsFromDisk,
  writeRoutingMap,
} from "@/lib/wiki/page/routing-map";
import { unwrapUnresolvedTitleOnlyCrossLinks } from "@/lib/wiki/links/crosslinks";
import {
  commitWikiBatch,
  type CommitWikiBatch,
  type WikiBatchMutationResult,
} from "@/lib/wiki/publish/batch-commit";
import {
  persistPlanningThroughput,
  recordPlanningThroughput,
} from "./planning-throughput-service";
import {
  generatePageGroup,
  planGenerationGroups,
  type GroupedGenerationResult,
} from "@/lib/wiki/generate/grouped-generation";
import {
  transitionProposals,
  type ProposalTransition,
} from "./proposal-backlog";

/**
 * Who every write of an outline batch acts for (ADR-0059). A batch runs only
 * after a person approved its Pages in the web app's Planning flow, so it is
 * theirs; no unattended lane drives this runner.
 */
const OUTLINE_BATCH_AUTHORITY: CallerAuthority = "human";

/**
 * Batch tasks in flight. The same bound as the project's Agent capacity pool:
 * a larger batch cap would only queue inside the pool, and a smaller one (the
 * old fixed 3) silently ignored `CODEWIKI_AGENT_CONCURRENCY`.
 */
export const batchConcurrency = configuredAgentCapacity;

/** The generation call, injectable so the runner's concurrency + partial-failure
 *  logic is unit-testable without a real Agent, filesystem, or MDX runtime. */
export type GenerateFn = (
  opts: GenerateExecutionOptions,
) => Promise<GenerateExecutionResult>;

/** The Category rollup call (ADR-0032), injectable for the same reason — the
 *  batch-completion hook is testable without a real Agent or filesystem. */
export type CategorizeFn = typeof rebalanceCategories;
export type GenerateGroupFn = typeof generatePageGroup;
export type UpdateBacklogStatusFn = typeof transitionProposals;

/**
 * Move one proposal through the ADR-0038 machine (COD-171).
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
 * Reconcile title-only links only after the corresponding batch mutations have
 * landed. The map is built from those actual disk pages, so a failed same-batch
 * target is absent while existing and successful targets remain resolvable.
 * Fresh outline pages are rolled back if any read/rewrite fails; this prevents
 * the caller from marking a partially reconciled batch done.
 */
async function reconcileBatchCrossLinks(
  projectPath: string,
  cwd: string,
  wikiDir: string,
  deferred: readonly DeferredBatchPage[],
  context: {
    results: readonly WikiBatchMutationResult<PublishedPage>[];
  },
): Promise<void> {
  const committed = context.results.flatMap((result, index) => {
    if (!result.ok || !result.changed) return [];
    const generated = result.value;
    const page = deferred[index]?.page;
    if (!page || !generated?.slug) return [];
    return [{ generated, page }];
  });

  try {
    // Construct this map only after all mutation functions have returned.  It
    // therefore contains every successful same-batch Page while excluding a
    // mutation that failed to publish.  This is intentionally inside the try:
    // a malformed page or read error must trigger the fresh-page rollback too.
    const map = buildRoutingMap(await pageInputsFromDisk(wikiDir));
    const docs = await loadPageDocs(wikiDir);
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
        // accepted rather than written straight to disk (ADR-0047). The batch
        // owns the one map rebuild that follows all of its writes.
        const accepted = await prepare({
          intent: { kind: "link-rebind" },
          source: joinPage(doc.data, next.body),
          // Read above, under the batch's lock.
          prior: doc.source,
          slug: doc.slug,
          cwd,
          wikiDir,
          authority: OUTLINE_BATCH_AUTHORITY,
        });
        if (accepted.ok) {
          await publish(accepted.page, {
            wikiDir,
            rebuildRoutingMap: false,
            context: "batch crosslink reconciliation",
          });
        } else {
          // Report and move on. The rollback below deletes every Page of the
          // batch, which is the right answer for a corpus that could not be
          // read — but not for one Page whose unwrapped body failed the gate.
          // That Page keeps its dangling title-only link, which the reader
          // already renders as plain text, and the other eleven survive.
          appendBatchStdout(
            projectPath,
            page.id,
            `[crosslink reconciliation] left ${next.removed} dangling link${next.removed === 1 ? "" : "s"} in place: ${accepted.errors.join("; ")}\n`,
          );
          continue;
        }
      }
      appendBatchStdout(
        projectPath,
        page.id,
        `[crosslink reconciliation] removed ${next.removed} dangling title-only link${next.removed === 1 ? "" : "s"}.\n`,
      );
    }
  } catch (error) {
    // Outline generation only creates fresh Pages. Remove every successful
    // write in this batch before reporting a hook failure, then heal the map
    // from the remaining source-of-truth pages. Deletion is best effort so the
    // original reconciliation error remains visible to the caller.
    const rollbackErrors: unknown[] = [];
    for (const { generated } of committed) {
      try {
        await deletePage(generated.slug, { wikiDir });
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    try {
      await writeRoutingMap(wikiDir);
    } catch (mapError) {
      rollbackErrors.push(mapError);
    }
    if (rollbackErrors.length > 0) {
      const detail = rollbackErrors
        .map((item) => (item instanceof Error ? item.message : String(item)))
        .join("; ");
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
  abortSignal: AbortSignal;
  generate: GenerateFn;
  initialOutput?: { source: string | null; complete: boolean };
  initialEvidence?: import("@/lib/wiki/generate/generation-evidence").GenerationEvidence;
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
      authority: OUTLINE_BATCH_AUTHORITY,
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

    if (result.ok && "publish" in result) {
      return [{ page, prepared: result }];
    } else if (result.ok) {
      patchBatchPage(projectPath, page.id, {
        status: "done",
        slug: result.slug,
        path: result.path,
        url: result.url,
        attempts: result.attempts,
        finishedAt: new Date().toISOString(),
      });
      await moveBacklog(wikiDir, page.id, "complete", updateBacklogStatus);
    } else if (result.phase === "cancelled") {
      // Cancellation isn't a failure of this page — the outer cancel
      // handler at the end of runBatch will sweep through and mark this
      // row with a "Cancelled by user" error. Skip writing a per-page
      // generic failure here so we don't race ahead with a noisier message.
      patchBatchPage(projectPath, page.id, {
        status: "failed",
        error: "Cancelled by user",
        attempts: result.attempts,
        finishedAt: new Date().toISOString(),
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
  /** Generation call; defaults to the real `generatePage`. Injected in tests. */
  generate?: GenerateFn;
  /** Category reconciliation call; defaults to `rebalanceCategories`. */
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
};

async function runGroupedPages(input: {
  projectPath: string;
  pages: BatchPageState[];
  agent: Agent;
  cwd: string;
  wikiDir: string;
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
      authority: OUTLINE_BATCH_AUTHORITY,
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
    if (signal.aborted || (error instanceof Error && error.message === "Cancelled")) {
      for (const page of pages) {
        patchBatchPage(projectPath, page.id, {
          status: "failed",
          error: "Cancelled by user",
          finishedAt: new Date().toISOString(),
        });
      }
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
    generate = generatePage,
    categorize = rebalanceCategories,
    groupedGeneration = process.env.CODEWIKI_GROUPED_GENERATION === "1",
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
    // policy ADR-0011 had when each Page wrote immediately.
    // Agent calls finish out of order; disk publication follows approved batch
    // order so slug suffixes and routing-map diffs stay deterministic.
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
      deferred.map(({ prepared }) => async () => ({
        changed: true,
        value: await prepared.publish(),
      })),
      {
        afterMutations: (context) =>
          reconcileBatchCrossLinks(projectPath, cwd, wikiDir, deferred, context),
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
          finishedAt: new Date().toISOString(),
        });
        await moveBacklog(wikiDir, page.id, "complete", updateBacklogStatus);
      }
    }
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
        patchBatchPage(projectPath, p.id, {
          status: "failed",
          error: "Cancelled by user",
          finishedAt: new Date().toISOString(),
        });
      }
    }
  }

  // Category tier (ADR-0032): reconcile after bootstrap and after any batch
  // that can introduce a root Page. A failed pass leaves the new Pages
  // *un-shelved*, which ADR-0032 settles is "never a broken state" — so it is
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
      {
        // Publication resolves and trunk-checks the anchor for every Category
        // page it stamps, so this no longer pre-reads HEAD to hand one over.
        const res = await timing.measure("categorize", () => categorize({
          wikiDir,
          agent,
          cwd,
          authority: OUTLINE_BATCH_AUTHORITY,
          signal,
          onChunk: (chunk) => {
            if (stillOurs()) appendCategoryStdout(projectPath, chunk);
          },
        }));
        if (!signal.aborted && res.ok && res.status === "applied") {
          // category-service owns the one routing-map rebuild for its writes.
          categoryLanding = res.created[0]?.slug;
        } else if (!signal.aborted && !res.ok) {
          categoryFailure = res.error;
        }
      }
    } catch (err) {
      if (!signal.aborted) {
        categoryFailure = err instanceof Error ? err.message : String(err);
      }
    }
  }

  // Pick a done-landing slug: a freshly-created Category shelf if we made one,
  // else any page that produced an overview, else the alphabetically-first
  // generated page. Used by the Summary "Back to wiki" CTA per ADR-0011.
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
  // in which *every* page carries the cancellation error, so a cancel that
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
 * Re-run a single failed page in place. Used by the Summary view's
 * "Retry just this one" button.
 */
export async function retryOnePage(opts: {
  projectPath: string;
  pageId: string;
  agent: Agent;
  cwd: string;
  wikiDir: string;
  generate?: GenerateFn;
}): Promise<void> {
  const { projectPath, pageId, agent, cwd, wikiDir, generate = generatePage } = opts;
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
  // visually without leaving /wiki/plan per ADR-0011.
  await runOnePage({
    projectPath,
    page: { ...page, status: "running" },
    agent,
    cwd,
    wikiDir,
    abortSignal: controller.signal,
    generate,
  });
  await persistPlanningThroughput({ projectPath, wikiDir, context: "outline-batch" });
}
