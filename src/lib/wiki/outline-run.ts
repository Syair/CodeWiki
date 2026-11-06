import { readDecisionSettings } from "@/lib/decisions/store";
/**
 * Orchestrates the Survey + Outline agent runs that produce a draft outline.
 *
 * Fire-and-forget — the API route kicks this off and returns 200; the
 * PlanShell polls /api/outline/state to see updates. State mutations are
 * applied as chunks arrive so polling clients see live progress.
 *
 * On success: surveyMarkdown is written to disk at `.codewiki/.survey.md`
 * (so future regen runs and the user have an audit trail) and reused while the
 * repository content identity remains unchanged. draftPages is populated and
 * the phase transitions through surveying → outlining → review.
 *
 * On failure: phase → error, errorMessage holds the human-readable cause.
 * Partial state (e.g. survey done, outline failed) is preserved on the
 * state object so the UI can offer "re-propose" without re-surveying.
 *
 * Every state write is gated on the run's identity (`outline-state`'s
 * `runId`): a pipeline that resumes from an await after its run was superseded
 * drops the write instead of landing it on whatever run holds the store now.
 */

import { mkdir, readFile } from "node:fs/promises";
import { relative } from "node:path";
import { isCancellation } from "@/lib/agents/cancellation";
import { agentExitMessage, invokeWithTransientRetry } from "@/lib/agents/failure";
import { type Agent } from "@/lib/agents/agent";
import { generateValidatedJson } from "@/lib/agents/agent-json";
import { surveyPath } from "@/lib/wiki/layout";
import {
  buildSurveyPrompt,
  buildOutlinePrompt,
} from "@/lib/wiki/outline-prompts";
import { flagRunbookTitle } from "@/lib/wiki/title-rule";
import { bootstrapCodeGraph } from "@/lib/wiki/code-graph/area-outline";
import {
  extractOutlineJson,
  ProposalSetSchema,
  type ProposalSet,
} from "@/lib/wiki/outline-schema";
import {
  currentRunId,
  appendOutlineStdout,
  appendSurveyMarkdown,
  draftFromProposed,
  getAbortController,
  patchState,
  patchScout,
  startPlanningHeartbeat,
  startPlanningProgress,
  updatePlanningProgress,
  setCancelled,
  setError,
  transitionPhase,
  getState,
  type DraftPage,
  type OutlineState,
  type PreparedPlanningRun,
  type PlanningProgressPatch,
  type PlanningProgressStage,
} from "@/lib/wiki/outline-state";
import type { OutlinePhase } from "@/lib/wiki/outline-phase";
import { isScoutPlan, type ScoutPlanKind } from "@/lib/wiki/planning-contract";
import { repoFileReader } from "@/lib/util/repo-file";
import { avoidedInvocationRecord } from "@/lib/wiki/planning-throughput";
import { runScouts, proposeSliceScout, withScoutCache } from "@/lib/wiki/scout-run";
import { scoutCacheDir } from "@/lib/wiki/layout";
import type { ProjectAgentTelemetry } from "@/lib/wiki/agent-telemetry";
import { foldScoutResults } from "@/lib/wiki/scout-pipeline";
import type { PageSummary } from "@/lib/wiki/read";
import { findDuplicate } from "@/lib/wiki/expand";
import { activeDecisionFor } from "@/lib/wiki/planning-decisions";
import { discoveryProposalEvidence } from "@/lib/wiki/proposal-evidence";
import {
  persistPlanningThroughput,
  recordPlanningThroughput,
} from "@/lib/wiki/planning-throughput-service";
import { loadOrBuildRoutingMap, type RoutingMap } from "@/lib/wiki/routing-map";
import { buildPlanningBrief } from "@/lib/wiki/planning-brief";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { systemGit, type GitPort } from "@/lib/git";
import { repositoryContentKey } from "@/lib/wiki/repository-content";
import { readCachedSurvey, writeSurveyCache } from "@/lib/wiki/survey-cache";
import { readCachedBootstrap, writeBootstrapCache } from "@/lib/wiki/bootstrap-cache";
import { readCachedDiscovery, writeDiscoveryCache } from "@/lib/wiki/discovery-cache";

/** The committed Survey a re-Survey extends; absent on a first run. */
async function readPreviousSurvey(wikiDir: string): Promise<string | null> {
  try {
    return await readFile(surveyPath(wikiDir), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

async function writeSurveyFile(wikiDir: string, markdown: string): Promise<void> {
  await mkdir(wikiDir, { recursive: true });
  const path = surveyPath(wikiDir);
  await atomicReplace(path, markdown);
}

export type RunPipelineOptions = {
  projectPath: string;
  agent: Agent;
  cwd: string;
  /** Wiki output dir (ADR-0023) — where the survey file and clusters land. */
  wikiDir: string;
  existingPages: PageSummary[];
  /** Reuse the completed Survey or frozen slice scope for Re-propose. */
  reuseSurvey?: boolean;
  /** Frozen lifecycle scope resolved before any Agent call. */
  preparedRun: PreparedPlanningRun;
  /** Override for tests; production refreshes the complete map immediately before merge. */
  loadCurrentMap?: (wikiDir: string) => Promise<RoutingMap>;
  /** Repository identity seam for persisted Survey reuse. */
  git?: GitPort;
  /** Fresh-wiki bootstrap seam for cache regression tests. */
  bootstrap?: typeof bootstrapCodeGraph;
  /** The sink the resolved Agent reports through, so this run can claim it. */
  telemetry?: ProjectAgentTelemetry;
  /** Transient-backoff wait, injected so tests don't sit one out. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

/** One progress update; the stage owns the counters it names. */
type ProgressEvent = { stage: PlanningProgressStage } & PlanningProgressPatch;

/**
 * One Planning run as its intent body sees it. Every write goes through here
 * and is gated on the run's identity (`outline-state`'s `runId`): a body that
 * resumes from an await after its run was superseded — cancel aborts the
 * signal, the user starts a fresh plan, and only then does the SIGTERMed Agent
 * call resolve — drops the write instead of landing it on whatever run holds
 * the store now. `setError` bypasses `canTransition` entirely, so an ungated
 * failure would drop the *new* run into `error`. `runBatch` uses the same
 * token.
 */
type PlanningRun = {
  readonly projectPath: string;
  readonly signal: AbortSignal;
  stillOurs(): boolean;
  patch(patch: Partial<OutlineState>): void;
  transition(phase: OutlinePhase): void;
  fail(message: string): void;
  /** True — after recording the cancellation — when the run was cancelled. */
  stopIfCancelled(): boolean;
  report(event: ProgressEvent): void;
  /** Agent output streamed into the outline log, counted as activity. */
  streamOutline(chunk: string): void;
  /** Land the proposals: review, or the Summary's "no proposals" outcome. */
  landDrafts(
    drafts: DraftPage[],
    noProposals: { gapsConsidered: number; hiddenByDecisions: number },
  ): void;
};

/**
 * The one entry around every intent (ADR-0034): run identity, the liveness
 * heartbeat, telemetry ownership, the crash-to-error rule, and closing out the
 * run's throughput — once, for whichever body runs.
 */
async function withPlanningRun(
  opts: RunPipelineOptions,
  body: (run: PlanningRun) => Promise<void>,
): Promise<void> {
  const { projectPath, wikiDir } = opts;
  const controller = getAbortController(projectPath);
  if (!controller) throw new Error("No abort controller for outline run");
  const runId = currentRunId(projectPath);
  const stillOurs = () => currentRunId(projectPath) === runId;
  const run: PlanningRun = {
    projectPath,
    signal: controller.signal,
    stillOurs,
    patch: (patch) => {
      if (stillOurs()) patchState(projectPath, patch);
    },
    transition: (phase) => {
      if (stillOurs()) transitionPhase(projectPath, phase);
    },
    fail: (message) => {
      if (stillOurs()) setError(projectPath, message);
    },
    stopIfCancelled: () => {
      if (!controller.signal.aborted) return false;
      if (stillOurs()) setCancelled(projectPath);
      return true;
    },
    report: ({ stage, ...patch }) => {
      if (!stillOurs()) return;
      const current = getState(projectPath).progress;
      if (!current || current.stage !== stage) {
        startPlanningProgress(projectPath, stage, patch);
      } else {
        updatePlanningProgress(projectPath, patch);
      }
    },
    streamOutline: (chunk) => {
      if (!stillOurs()) return;
      appendOutlineStdout(projectPath, chunk);
      updatePlanningProgress(projectPath, {});
    },
    landDrafts: (drafts, noProposals) => {
      if (!stillOurs()) return;
      if (drafts.length === 0) {
        patchState(projectPath, {
          draftPages: drafts,
          outcome: { kind: "no-proposals", ...noProposals },
        });
        transitionPhase(projectPath, "summary");
      } else {
        patchState(projectPath, { draftPages: drafts, outcome: undefined });
        transitionPhase(projectPath, "review");
      }
    },
  };

  const stopHeartbeat = startPlanningHeartbeat(projectPath);
  // The Agent arrives capacity-limited and metered from resolution (COD-172);
  // this run only declares that it owns the telemetry it reports, so a
  // superseded run's draining children stop billing the new one.
  opts.telemetry?.ownedBy(runId);
  try {
    await body(run);
  } catch (err) {
    run.fail(err instanceof Error ? err.message : String(err));
  } finally {
    stopHeartbeat();
    // Summarising throughput reads and finalises the *current* run's counters,
    // so a superseded run must not close a run it no longer owns.
    const terminal = getState(projectPath);
    if (
      stillOurs() &&
      (terminal.phase === "error" ||
        (terminal.phase === "summary" && terminal.batch.length === 0))
    ) {
      await persistPlanningThroughput({ projectPath, wikiDir, context: "outline-run" });
    }
  }
}

/**
 * Runs the Survey when the intent requires it, then proposes Pages through the
 * intent's own body. Updates state in place and returns at the next stable
 * phase (review on success, summary when nothing new was found, error on
 * failure).
 */
export function runOutlinePipeline(opts: RunPipelineOptions): Promise<void> {
  return withPlanningRun(opts, async (run) => {
    const { preparedRun } = opts;
    // A Coverage- or Area-scoped run (COD-69/COD-71/COD-94) has an explicit
    // target set instead of a Survey, so it proceeds directly to scouts.
    if (isScoutPlan(preparedRun)) return runScoutBatch(run, opts, preparedRun);
    const repositoryKey = opts.reuseSurvey ? null : await runSurvey(run, opts);
    if (repositoryKey === undefined) return;
    if (preparedRun.kind === "bootstrap") return runBootstrap(run, opts, repositoryKey);
    return runDiscovery(run, opts, preparedRun, repositoryKey);
  });
}

function repositoryKeyOf(opts: RunPipelineOptions): Promise<string | null> {
  return repositoryContentKey(opts.cwd, opts.git ?? systemGit, {
    excludeRoots: [relative(opts.cwd, opts.wikiDir)],
  });
}

/**
 * Persist a reuse cache only if the repository still has the identity the
 * pass ran against: a change while the Agent worked would bind its output to
 * content it never saw. Caches are advisory, so a failed write is logged and
 * the run goes on.
 */
async function cacheIfUnchanged(
  opts: RunPipelineOptions,
  repositoryKey: string | null,
  label: string,
  write: () => Promise<void>,
): Promise<void> {
  if (!repositoryKey || repositoryKey !== (await repositoryKeyOf(opts))) return;
  try {
    await write();
  } catch (error) {
    console.error(`[outline-run] failed to persist ${label} cache:`, error);
  }
}

/**
 * The Survey pass, reused while the repository's content identity holds.
 * Already in `surveying`: `planning-ops` transitions idle → surveying before
 * launching the pipeline. Resolves to the repository key the pass ran against
 * (null when the repository has none), or `undefined` once the run has ended.
 */
async function runSurvey(
  run: PlanningRun,
  opts: RunPipelineOptions,
): Promise<string | null | undefined> {
  const { agent, cwd, wikiDir, sleep } = opts;
  const repositoryKey = await repositoryKeyOf(opts);
  const cachedSurvey = repositoryKey ? await readCachedSurvey(wikiDir, repositoryKey) : null;
  if (cachedSurvey) {
    run.patch({ surveyMarkdown: cachedSurvey.trim(), surveyDone: true });
    return repositoryKey;
  }
  const surveyPrompt = buildSurveyPrompt({ previousSurvey: await readPreviousSurvey(wikiDir) });
  const surveyResult = await invokeWithTransientRetry(
    () =>
      agent.invoke(surveyPrompt, {
        cwd,
        signal: run.signal,
        onChunk: (chunk) => {
          if (!run.stillOurs()) return;
          appendSurveyMarkdown(run.projectPath, chunk);
          updatePlanningProgress(run.projectPath, {});
        },
        attribution: { stage: "survey" },
      }),
    {
      signal: run.signal,
      sleep,
      // The failed attempt streamed into the Survey; the retry starts it over.
      onRetry: () => run.patch({ surveyMarkdown: "" }),
    },
  );
  if (isCancellation(surveyResult, run.signal)) {
    run.stopIfCancelled();
    return undefined;
  }
  if (surveyResult.code !== 0) {
    run.fail(agentExitMessage("Survey agent", surveyResult));
    return undefined;
  }
  if (!run.stillOurs()) return undefined;
  const survey = getState(run.projectPath).surveyMarkdown.trim();
  if (!survey) {
    run.fail("Survey agent produced no output");
    return undefined;
  }
  await writeSurveyFile(wikiDir, survey);
  run.patch({ surveyDone: true });
  await cacheIfUnchanged(opts, repositoryKey, "Survey", () =>
    writeSurveyCache(wikiDir, repositoryKey!, survey),
  );
  return repositoryKey;
}

/** Enter `outlining` with a fresh outline log, at the intent's first stage. */
function beginOutlining(run: PlanningRun, first: ProgressEvent): void {
  run.transition("outlining");
  run.patch({ outlineStdout: "", outlineAttempt: 1, outlineErrors: [] });
  run.report(first);
}

/**
 * Coverage planning batch (COD-94, ADR-0031): scout the pre-selected slices in
 * bounded waves, tracking per-slice progress in `scouts[]`, then one merge pass
 * produces the draft proposals. Reuses the review gate downstream.
 */
async function runScoutBatch(
  run: PlanningRun,
  opts: RunPipelineOptions,
  preparedRun: Extract<PreparedPlanningRun, { kind: ScoutPlanKind }>,
): Promise<void> {
  const { projectPath, signal } = run;
  const { agent, cwd, wikiDir, loadCurrentMap = loadOrBuildRoutingMap } = opts;
  beginOutlining(run, {
    stage: "scouting",
    completed: 0,
    total: preparedRun.slices.length,
    activeUnits: [],
    candidateCount: 0,
  });
  run.patch({
    scouts: preparedRun.slices.map((s) => ({
      sliceId: s.id,
      kind: s.kind,
      areaTitles: s.areaTitles,
      status: "queued" as const,
    })),
  });

  const decisionSettings = await readDecisionSettings();
  const { results } = await runScouts({
    decisionSettings,
    slices: preparedRun.slices,
    agent,
    cwd,
    signal,
    // Reuse prior proposals for slices whose scoped files are byte-identical
    // (COD-94): a replan on an unchanged repo skips the per-slice agent call.
    propose: withScoutCache(proposeSliceScout, {
      dir: scoutCacheDir(wikiDir),
      onCache: (result, sliceId) => {
        if (!run.stillOurs()) return;
        recordPlanningThroughput(projectPath, { kind: "scout-cache", result });
        // A hit spends no Agent call; log it as avoided, never as real.
        if (result === "hit") {
          recordPlanningThroughput(projectPath, {
            kind: "invocation",
            record: avoidedInvocationRecord({ stage: "scout", unit: sliceId, agent }),
          });
        }
      },
    }),
    onValidationRetry: () => {
      if (!run.stillOurs()) return;
      recordPlanningThroughput(projectPath, { kind: "validation-retry" });
      run.report({ stage: "validating" });
    },
    onProgress: (p) => {
      if (!run.stillOurs()) return;
      if (p.status === "running") patchScout(projectPath, p.sliceId, { status: "running" });
      else if (p.status === "done")
        patchScout(projectPath, p.sliceId, { status: "done", candidates: p.candidates });
      else patchScout(projectPath, p.sliceId, { status: "failed", error: p.error });
      const scouts = getState(projectPath).scouts ?? [];
      run.report({
        stage: "scouting",
        completed: scouts.filter((scout) => scout.status === "done" || scout.status === "failed").length,
        total: scouts.length,
        activeUnits: scouts.filter((scout) => scout.status === "running").map((scout) => scout.sliceId),
        candidateCount: scouts.reduce((count, scout) => count + (scout.candidates ?? 0), 0),
      });
    },
  });
  if (run.stopIfCancelled()) return;

  const candidateCount = results.reduce((count, scout) => count + scout.candidates.length, 0);
  run.report({ stage: "merging", completed: 0, total: 1, activeUnits: ["merge"], candidateCount });
  const currentMap = await loadCurrentMap(wikiDir);
  const currentBrief = buildPlanningBrief({
    map: currentMap,
    focusFiles: preparedRun.slices.flatMap((slice) => slice.seedGaps),
    focusAreaIds: preparedRun.slices.flatMap((slice) => slice.areaIds),
  });
  // Merge, fold Handoffs, persist: the shared spine both scout lanes run
  // (COD-169). The progress reporting around it is this lane's own.
  const scope = getState(projectPath).scope;
  const folded = await foldScoutResults({
    decisionSettings,
    lane: "foreground",
    cwd,
    wikiDir,
    agent,
    slices: preparedRun.slices,
    scouts: results,
    map: currentMap,
    planningBrief: currentBrief.text,
    activeDecisions: getState(projectPath).planningDecisions,
    pageBudget: preparedRun.pageBudget,
    forcedParent: scope?.kind === "area" ? scope.parentId : null,
    // The identity this batch was prepared under (COD-168), so preparation
    // and completion are one observed run, not two.
    ...(preparedRun.frontierRunId ? { runId: preparedRun.frontierRunId } : {}),
    signal,
    onValidationRetry: () => {
      if (!run.stillOurs()) return;
      recordPlanningThroughput(projectPath, { kind: "validation-retry" });
      run.report({ stage: "validating", activeUnits: ["merge"], candidateCount });
    },
    // The merge is done; the frontier fold and the backlog write are next.
    onMerged: () =>
      run.report({ stage: "saving", completed: 0, total: 1, activeUnits: ["proposals"], candidateCount }),
  });
  if (run.stopIfCancelled()) return;
  if (!folded.ok) {
    run.fail(`Merge failed: ${folded.error}`);
    return;
  }

  run.report({ stage: "merging", completed: 1, total: 1, activeUnits: [], candidateCount });
  run.report({
    stage: "proposing",
    completed: folded.proposals.length,
    total: folded.proposals.length,
    activeUnits: [],
    candidateCount,
  });
  run.report({ stage: "saving", completed: 1, total: 1, activeUnits: [], candidateCount });
  // The backlog write above is run-independent (it is keyed by evidence, not
  // by run); landing the draft into the store is gated like every write.
  run.landDrafts(folded.drafts, {
    gapsConsidered: isScoutPlan(scope) ? scope.batch.gapsConsidered : 0,
    hiddenByDecisions: folded.hiddenByDecisions,
  });
}

/**
 * Round-1 area bootstrap (ADR-0022): the code-graph partition is the outline.
 * Only on a fresh wiki. Batch completion categorizes the approved Area
 * overviews once they exist on disk with ids (ADR-0032).
 */
async function runBootstrap(
  run: PlanningRun,
  opts: RunPipelineOptions,
  repositoryKey: string | null,
): Promise<void> {
  const { agent, cwd, wikiDir, bootstrap = bootstrapCodeGraph } = opts;
  // The bootstrap callback moves this through indexing → clustering.
  beginOutlining(run, { stage: "indexing", completed: 0 });
  const survey = getState(run.projectPath).surveyMarkdown;
  const cached = repositoryKey
    ? await readCachedBootstrap({ wikiDir, repositoryKey, survey })
    : null;
  if (cached) {
    run.report({ stage: "saving", completed: 1, total: 1, activeUnits: [], candidateCount: cached.length });
    run.patch({ draftPages: cached.map((page) => draftFromProposed(page)) });
    run.transition("review");
    return;
  }
  const result = await bootstrap({
    cwd,
    wikiDir,
    survey,
    agent,
    signal: run.signal,
    onProgress: (p) =>
      run.report({
        stage: p.stage,
        completed: p.completed,
        total: p.total,
        activeUnits: p.activeUnits,
        candidateCount: "candidateCount" in p ? p.candidateCount : undefined,
      }),
    onValidationRetry: () => run.report({ stage: "validating", activeUnits: ["area-naming"] }),
    onChunk: run.streamOutline,
  });
  if (run.stopIfCancelled()) return;
  if (!result.ok) {
    run.fail(result.error);
    return;
  }
  const pageCount = result.pages.length;
  run.report({ stage: "proposing", completed: pageCount, total: pageCount, activeUnits: [], candidateCount: pageCount });
  run.report({ stage: "saving", completed: 0, total: 1, activeUnits: ["bootstrap"], candidateCount: pageCount });
  await cacheIfUnchanged(opts, repositoryKey, "bootstrap", () =>
    writeBootstrapCache({ wikiDir, repositoryKey: repositoryKey!, survey, pages: result.pages }),
  );
  run.report({ stage: "saving", completed: 1, total: 1, activeUnits: [], candidateCount: pageCount });
  run.patch({ draftPages: result.pages.map((p) => draftFromProposed(p)) });
  run.transition("review");
}

/**
 * Discovery (ADR-0034): one Outline pass over the Survey for concepts the
 * established wiki does not own yet, filtered against the Routing map and the
 * durable Planning decisions.
 */
async function runDiscovery(
  run: PlanningRun,
  opts: RunPipelineOptions,
  preparedRun: Extract<PreparedPlanningRun, { kind: "discovery" }>,
  repositoryKey: string | null,
): Promise<void> {
  const { agent, cwd, wikiDir, existingPages, sleep } = opts;
  beginOutlining(run, { stage: "proposing", completed: 0, total: 1 });
  const survey = getState(run.projectPath).surveyMarkdown;
  const identity = repositoryKey
    ? { repositoryKey, survey, existingPages, planningBrief: preparedRun.brief.text }
    : null;
  const cached = identity ? await readCachedDiscovery(wikiDir, identity) : null;
  let pages: ProposalSet["pages"];
  if (cached) {
    pages = cached;
    run.report({ stage: "proposing", completed: pages.length, total: pages.length, activeUnits: [], candidateCount: pages.length });
  } else {
    // The shared agent → JSON → validate → retry loop (COD-46); the callbacks
    // below are the outline pass's own live polling state.
    const outcome = await generateValidatedJson<ProposalSet, ProposalSet>({
      agent,
      label: "Outline",
      cwd,
      signal: run.signal,
      attribution: { stage: "outline" },
      maxAttempts: 2,
      ...(sleep ? { sleep } : {}),
      buildPrompt: (validationErrors) =>
        buildOutlinePrompt({
          survey,
          existingPages,
          planningBrief: preparedRun.brief.text,
          validationErrors: validationErrors.length > 0 ? validationErrors : undefined,
        }),
      onAttempt: (attempt) => {
        run.patch({ outlineAttempt: attempt });
        if (attempt > 1 && run.stillOurs()) {
          recordPlanningThroughput(run.projectPath, { kind: "validation-retry" });
        }
        run.report({ stage: "proposing", completed: 0, total: 1, activeUnits: ["outline"] });
      },
      onValidationRetry: (validationErrors) => run.patch({ outlineErrors: validationErrors }),
      onChunk: run.streamOutline,
      // Extraction is the first thing done with a good response, so this is
      // where the pass stops proposing and starts validating.
      extract: (stdout) => {
        run.report({ stage: "validating", completed: 0, total: 1, activeUnits: ["outline"] });
        return extractOutlineJson(stdout);
      },
      schema: ProposalSetSchema,
      // Topic-noun title rule (ADR-0022, COD-35): reject runbook titles so the
      // agent retries with topic nouns instead of process/how-to phrasing.
      transform: (proposals) => {
        const titleIssues = proposals.pages
          .map((p) => {
            const reason = flagRunbookTitle(p.title);
            return reason ? `title "${p.title}": ${reason}` : null;
          })
          .filter((x): x is string => x !== null);
        return titleIssues.length > 0 ? { errors: titleIssues } : { value: proposals };
      },
    });
    if (!outcome.ok) {
      // `errors` is present only when the attempt budget ran out, which is
      // what separates a badly answered pass from a cancelled or crashed one.
      if (outcome.errors) {
        run.patch({ outlineErrors: outcome.errors });
        run.fail(
          `Outline validation failed${outcome.errors.length > 0 ? `: ${outcome.errors.join("; ")}` : ""}`,
        );
      } else {
        run.fail(outcome.error);
      }
      return;
    }
    pages = outcome.value.pages;
    run.report({ stage: "proposing", completed: pages.length, total: pages.length, activeUnits: [], candidateCount: pages.length });
    if (identity) {
      await cacheIfUnchanged(opts, repositoryKey, "Discovery", async () => {
        run.report({ stage: "saving", completed: 0, total: 1, activeUnits: ["discovery-cache"], candidateCount: pages.length });
        await writeDiscoveryCache(wikiDir, identity, pages);
      });
    }
  }

  const readSource = repoFileReader(cwd);
  const withEvidence = await Promise.all(
    pages.map(async (page) => ({
      ...page,
      evidence: await discoveryProposalEvidence({
        title: page.title,
        candidateReferences: page.candidate_references,
        map: preparedRun.map,
        planningBrief: preparedRun.brief.text,
        readSource,
      }),
    })),
  );
  const candidates = withEvidence.filter((page) => !findDuplicate(preparedRun.map, page.title));
  const decisions = getState(run.projectPath).planningDecisions;
  const novel = candidates.filter((page) => !activeDecisionFor(decisions, page, preparedRun.map));
  run.report({ stage: "saving", completed: 1, total: 1, activeUnits: [], candidateCount: pages.length });
  run.landDrafts(novel.map((p) => draftFromProposed(p)), {
    gapsConsidered: 0,
    hiddenByDecisions: candidates.length - novel.length,
  });
}
