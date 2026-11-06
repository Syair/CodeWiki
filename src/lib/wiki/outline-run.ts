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
 * Every terminal write is gated on the run's identity (`outline-state`'s
 * `runId`): a pipeline that resumes from an await after its run was superseded
 * drops the write instead of landing it on whatever run holds the store now.
 */

import { mkdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { agentFailureDetail } from "@/lib/agents/failure";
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
  type PreparedPlanningRun,
  type PlanningProgressStage,
} from "@/lib/wiki/outline-state";
import { avoidedInvocationRecord } from "@/lib/wiki/planning-throughput";
import { runScouts, proposeSliceScout, withScoutCache } from "@/lib/wiki/scout-run";
import { scoutCacheDir } from "@/lib/wiki/layout";
import type { ProjectAgentTelemetry } from "@/lib/wiki/agent-telemetry";
import { foldScoutResults } from "@/lib/wiki/scout-pipeline";
import type { PageSummary } from "@/lib/wiki/read";
import { findDuplicate } from "@/lib/wiki/expand";
import { activeDecisionFor } from "@/lib/wiki/planning-decisions";
import { computeScoutEvidenceHash, hashSliceFiles } from "@/lib/wiki/scout-cache";
import { noveltyMatches } from "@/lib/wiki/proposal-evidence";
import { roleOf } from "@/lib/wiki/schema";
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

async function readPreviousSurvey(wikiDir: string): Promise<string | null> {
  try {
    return await readFile(surveyPath(wikiDir), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    return null;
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

/**
 * The reason half of an "exited with code N" message. CLI agents print API
 * errors to stdout and exit 1 with an empty stderr, so the stream carrying the
 * message is picked by `agentFailureDetail`, not assumed here.
 */
function detailSuffix(res: { stdout: string; stderr: string }): string {
  const detail = agentFailureDetail(res);
  return detail ? `: ${detail}` : "";
}

/**
 * Runs the Survey when the tagged scope requires it, then proposes Pages.
 * Updates state in place and returns at the next stable phase
 * (review on success, error on failure).
 */
export async function runOutlinePipeline(opts: RunPipelineOptions): Promise<void> {
  const {
    projectPath,
    agent,
    cwd,
    wikiDir,
    existingPages,
    reuseSurvey,
    preparedRun,
    loadCurrentMap = loadOrBuildRoutingMap,
    git = systemGit,
    bootstrap = bootstrapCodeGraph,
    sleep,
  } = opts;
  const controller = getAbortController(projectPath);
  if (!controller) throw new Error("No abort controller for outline run");
  const signal = controller.signal;

  /**
   * Does this pipeline still own the project's run? Every write below happens
   * after an await, and cancellation is what makes the gap wide: cancel aborts
   * the signal, the user starts a fresh plan, and only then does the SIGTERMed
   * agent call resolve here. `setError` bypasses `canTransition` entirely, so an
   * unguarded `setCancelled(projectPath)` would drop the *new* run into
   * `error`. Comparing the run identity captured at launch makes a superseded
   * pipeline's terminal writes no-ops. `runBatch` uses the same token.
   */
  const runId = currentRunId(projectPath);
  const stillOurs = () => currentRunId(projectPath) === runId;
  const stopHeartbeat = startPlanningHeartbeat(projectPath);
  /** Terminal failure write — dropped once this pipeline has been superseded. */
  const failRun = (message: string): void => {
    if (stillOurs()) setError(projectPath, message);
  };
  const cancelRun = (): void => {
    if (stillOurs()) setCancelled(projectPath);
  };

  type ProgressEvent = {
    stage: PlanningProgressStage;
    completed?: number;
    total?: number;
    activeUnits?: string[];
    candidateCount?: number;
  };
  /** Apply progress only while this runner still owns the project state. */
  const reportProgress = (event: ProgressEvent): void => {
    if (!stillOurs()) return;
    const { stage, ...patch } = event;
    const current = getState(projectPath).progress;
    if (!current || current.stage !== stage) {
      startPlanningProgress(projectPath, stage, patch);
    } else {
      updatePlanningProgress(projectPath, patch);
    }
  };

  // The Agent arrives capacity-limited and metered from resolution (COD-172);
  // this pipeline only declares which run owns the telemetry it reports, so a
  // superseded pipeline's draining children stop billing the new run.
  opts.telemetry?.ownedBy(runId);

  // A Coverage- or Area-scoped run (COD-69/COD-71/COD-94) has an explicit target
  // set instead of a Survey, so it proceeds directly to scouts.
  const skipSurvey =
    reuseSurvey || preparedRun.kind === "batch" || preparedRun.kind === "area";
  const repositoryKeyOptions = { excludeRoots: [relative(cwd, wikiDir)] };

  let repositoryKey: string | null = null;
  try {
    /* Survey pass — already in `surveying`: `planning-ops` transitions idle →
     * surveying before launching this pipeline, and the paths that would need
     * the phase set here (Re-propose, batch, area) are exactly the ones
     * `skipSurvey` excludes. */
    if (!skipSurvey) {
      repositoryKey = await repositoryContentKey(cwd, git, repositoryKeyOptions);
      const cachedSurvey = repositoryKey
        ? await readCachedSurvey(wikiDir, repositoryKey)
        : null;
      if (cachedSurvey) {
        patchState(projectPath, {
          surveyMarkdown: cachedSurvey.trim(),
          surveyDone: true,
        });
      } else {
        const previous = await readPreviousSurvey(wikiDir);
        const surveyPrompt = buildSurveyPrompt({ previousSurvey: previous });
        const onChunk = (s: string) => {
          if (!stillOurs()) return;
          appendSurveyMarkdown(projectPath, s);
          updatePlanningProgress(projectPath, {});
        };
        const surveyResult = await agent.invoke(surveyPrompt, {
          cwd,
          signal,
          onChunk,
          attribution: { stage: "survey" },
        });
        if (signal.aborted) {
          cancelRun();
          return;
        }
        if (surveyResult.code !== 0) {
          failRun(
            `Survey agent exited with code ${surveyResult.code}${detailSuffix(surveyResult)}`,
          );
          return;
        }
        const survey = getState(projectPath).surveyMarkdown.trim();
        if (!survey) {
          failRun("Survey agent produced no output");
          return;
        }
        await writeSurveyFile(wikiDir, survey);
        patchState(projectPath, { surveyDone: true });
        if (
          repositoryKey &&
          repositoryKey === await repositoryContentKey(cwd, git, repositoryKeyOptions)
        ) {
          try {
            await writeSurveyCache(wikiDir, repositoryKey, survey);
          } catch (error) {
            console.error("[outline-run] failed to persist Survey cache:", error);
          }
        }
      }
    }

    /* Outline pass */
    transitionPhase(projectPath, "outlining");
    patchState(projectPath, {
      outlineStdout: "",
      outlineAttempt: 1,
      outlineErrors: [],
    });

    if (preparedRun.kind === "batch" || preparedRun.kind === "area") {
      reportProgress({
        stage: "scouting",
        completed: 0,
        total: preparedRun.slices.length,
        activeUnits: [],
        candidateCount: 0,
      });
    } else if (preparedRun.kind === "bootstrap") {
      // The bootstrap callback will move this through indexing → clustering.
      reportProgress({ stage: "indexing", completed: 0 });
    } else {
      reportProgress({ stage: "proposing", completed: 0, total: 1 });
    }

    const survey = getState(projectPath).surveyMarkdown;

    /* Coverage planning batch (COD-94, ADR-0031): scout the pre-selected slices
       in bounded waves, tracking per-slice progress in scouts[], then one merge
       pass produces the draft proposals. Reuses the review gate downstream. */
    if (preparedRun.kind === "batch" || preparedRun.kind === "area") {
      patchState(projectPath, {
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
            if (!stillOurs()) return;
            recordPlanningThroughput(projectPath, { kind: "scout-cache", result });
            // A hit spends no Agent call; log it as avoided, never as real.
            if (result === "hit") {
              recordPlanningThroughput(projectPath, {
                kind: "invocation",
                record: avoidedInvocationRecord({
                  stage: "scout",
                  unit: sliceId,
                  agent,
                }),
              });
            }
          },
        }),
        onValidationRetry: () => {
          if (!stillOurs()) return;
          recordPlanningThroughput(projectPath, { kind: "validation-retry" });
          reportProgress({
            stage: "validating",
          });
        },
        onProgress: (p) => {
          if (!stillOurs()) return;
          if (p.status === "running") patchScout(projectPath, p.sliceId, { status: "running" });
          else if (p.status === "done")
            patchScout(projectPath, p.sliceId, { status: "done", candidates: p.candidates });
          else patchScout(projectPath, p.sliceId, { status: "failed", error: p.error });
          const scouts = getState(projectPath).scouts ?? [];
          const completed = scouts.filter((scout) => scout.status === "done" || scout.status === "failed").length;
          const activeUnits = scouts.filter((scout) => scout.status === "running").map((scout) => scout.sliceId);
          const candidateCount = scouts.reduce((count, scout) => count + (scout.candidates ?? 0), 0);
          reportProgress({
            stage: "scouting",
            completed,
            total: scouts.length,
            activeUnits,
            candidateCount,
          });
        },
      });
      if (signal.aborted) {
        cancelRun();
        return;
      }

      const scoutCandidateCount = results.reduce((count, scout) => count + scout.candidates.length, 0);
      reportProgress({
        stage: "merging",
        completed: 0,
        total: 1,
        activeUnits: ["merge"],
        candidateCount: scoutCandidateCount,
      });
      const currentMap = await loadCurrentMap(wikiDir);
      const currentBrief = buildPlanningBrief({
        map: currentMap,
        focusFiles: preparedRun.slices.flatMap((slice) => slice.seedGaps),
        focusAreaIds: preparedRun.slices.flatMap((slice) => slice.areaIds),
      });
      // Merge, fold Handoffs, persist: the shared spine both scout lanes run
      // (COD-169). The progress reporting around it is this lane's own.
      const foldScope = getState(projectPath).scope;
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
        forcedParent: foldScope?.kind === "area" ? foldScope.parentId : null,
        // The identity this batch was prepared under (COD-168), so preparation
        // and completion are one observed run, not two.
        ...(preparedRun.frontierRunId ? { runId: preparedRun.frontierRunId } : {}),
        signal,
        onValidationRetry: () => {
          if (!stillOurs()) return;
          recordPlanningThroughput(projectPath, { kind: "validation-retry" });
          reportProgress({ stage: "validating", activeUnits: ["merge"], candidateCount: scoutCandidateCount });
        },
        // The merge is done; the frontier fold and the backlog write are next.
        onMerged: () => {
          if (!stillOurs()) return;
          reportProgress({
            stage: "saving",
            completed: 0,
            total: 1,
            activeUnits: ["proposals"],
            candidateCount: scoutCandidateCount,
          });
        },
      });
      if (signal.aborted) {
        cancelRun();
        return;
      }
      if (!folded.ok) {
        failRun(`Merge failed: ${folded.error}`);
        return;
      }

      reportProgress({
        stage: "merging",
        completed: 1,
        total: 1,
        activeUnits: [],
        candidateCount: scoutCandidateCount,
      });
      reportProgress({
        stage: "proposing",
        completed: folded.proposals.length,
        total: folded.proposals.length,
        activeUnits: [],
        candidateCount: scoutCandidateCount,
      });
      const draftPages = folded.drafts;
      reportProgress({
        stage: "saving",
        completed: 1,
        total: 1,
        activeUnits: [],
        candidateCount: scoutCandidateCount,
      });
      // The backlog write above is run-independent (it is keyed by evidence, not
      // by run), but landing the draft into the store is not.
      if (!stillOurs()) return;
      if (draftPages.length === 0) {
        const scope = getState(projectPath).scope;
        const gapsConsidered =
          scope?.kind === "batch" || scope?.kind === "area"
            ? scope.batch.gapsConsidered
            : 0;
        patchState(projectPath, {
          draftPages,
          outcome: {
            kind: "no-proposals",
            gapsConsidered,
            hiddenByDecisions: folded.hiddenByDecisions,
          },
        });
        transitionPhase(projectPath, "summary");
      } else {
        patchState(projectPath, { draftPages, outcome: undefined });
        transitionPhase(projectPath, "review");
      }
      return;
    }

    /* Round-1 area bootstrap (ADR-0022): the code-graph partition is the
       outline. Only on a fresh wiki; opt-in until COD-41 validates it. */
    if (preparedRun.kind === "bootstrap") {
      const survey = getState(projectPath).surveyMarkdown;
      const cached = repositoryKey
        ? await readCachedBootstrap({ wikiDir, repositoryKey, survey })
        : null;
      if (cached) {
        reportProgress({
          stage: "saving",
          completed: 1,
          total: 1,
          activeUnits: [],
          candidateCount: cached.length,
        });
        patchState(projectPath, {
          draftPages: cached.map((page) => draftFromProposed(page)),
        });
        transitionPhase(projectPath, "review");
        return;
      }
      const result = await bootstrap({
        cwd,
        wikiDir,
        survey,
        agent,
        signal,
        onProgress: (p) => {
          reportProgress({
            stage: p.stage,
            completed: p.completed,
            total: p.total,
            activeUnits: p.activeUnits,
            candidateCount: "candidateCount" in p ? p.candidateCount : undefined,
          });
        },
        onValidationRetry: () => {
          if (!stillOurs()) return;
          reportProgress({ stage: "validating", activeUnits: ["area-naming"] });
        },
        onChunk: (s) => {
          if (!stillOurs()) return;
          appendOutlineStdout(projectPath, s);
          updatePlanningProgress(projectPath, {});
        },
      });
      if (signal.aborted) {
        cancelRun();
        return;
      }
      if (!result.ok) {
        failRun(result.error);
        return;
      }
      reportProgress({
        stage: "proposing",
        completed: result.pages.length,
        total: result.pages.length,
        activeUnits: [],
        candidateCount: result.pages.length,
      });
      reportProgress({
        stage: "saving",
        completed: 0,
        total: 1,
        activeUnits: ["bootstrap"],
        candidateCount: result.pages.length,
      });
      if (
        repositoryKey &&
        repositoryKey === await repositoryContentKey(cwd, git, {
          excludeRoots: [relative(cwd, wikiDir)],
        })
      ) {
        try {
          await writeBootstrapCache({
            wikiDir,
            repositoryKey,
            survey,
            pages: result.pages,
          });
        } catch (error) {
          console.error("[outline-run] failed to persist bootstrap cache:", error);
        }
      }
      reportProgress({
        stage: "saving",
        completed: 1,
        total: 1,
        activeUnits: [],
        candidateCount: result.pages.length,
      });
      if (!stillOurs()) return;
      const draftPages = result.pages.map((p) => draftFromProposed(p));
      // Mark the run so batch completion categorizes the approved Area
      // overviews once they exist on disk with ids (ADR-0032).
      patchState(projectPath, { draftPages });
      transitionPhase(projectPath, "review");
      return;
    }

    const discoveryIdentity =
      !reuseSurvey && repositoryKey && preparedRun.kind === "discovery"
        ? {
            repositoryKey,
            survey,
            existingPages,
            planningBrief: preparedRun.brief.text,
          }
        : null;
    const cachedDiscovery = discoveryIdentity
      ? await readCachedDiscovery(wikiDir, discoveryIdentity)
      : null;
    let outline: ProposalSet | null = cachedDiscovery
      ? { pages: cachedDiscovery }
      : null;

    if (cachedDiscovery) {
      reportProgress({
        stage: "proposing",
        completed: cachedDiscovery.length,
        total: cachedDiscovery.length,
        activeUnits: [],
        candidateCount: cachedDiscovery.length,
      });
    }

    if (!outline) {
      // The shared agent → JSON → validate → retry loop (COD-46), which also
      // brings the transient-provider backoff this pass used to lack; the
      // callbacks below are the outline pass's own live polling state.
      const outcome = await generateValidatedJson<ProposalSet, ProposalSet>({
        agent,
        label: "Outline",
        cwd,
        signal,
        attribution: { stage: "outline" },
        maxAttempts: 2,
        ...(sleep ? { sleep } : {}),
        buildPrompt: (validationErrors) =>
          buildOutlinePrompt({
            survey,
            existingPages,
            planningBrief:
              preparedRun.kind === "discovery" ? preparedRun.brief.text : undefined,
            validationErrors:
              validationErrors.length > 0 ? validationErrors : undefined,
          }),
        onAttempt: (attempt) => {
          patchState(projectPath, { outlineAttempt: attempt });
          if (attempt > 1) recordPlanningThroughput(projectPath, { kind: "validation-retry" });
          reportProgress({
            stage: "proposing",
            completed: 0,
            total: 1,
            activeUnits: ["outline"],
          });
        },
        onValidationRetry: (validationErrors) => {
          patchState(projectPath, { outlineErrors: validationErrors });
        },
        onChunk: (s) => {
          if (!stillOurs()) return;
          appendOutlineStdout(projectPath, s);
          updatePlanningProgress(projectPath, {});
        },
        // Extraction is the first thing done with a good response, so this is
        // where the pass stops proposing and starts validating.
        extract: (stdout) => {
          reportProgress({ stage: "validating", completed: 0, total: 1, activeUnits: ["outline"] });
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
          return titleIssues.length > 0
            ? { errors: titleIssues }
            : { value: proposals };
        },
      });

      if (!outcome.ok) {
        // `errors` is present only when the attempt budget ran out, which is
        // what separates a badly answered pass from a cancelled or crashed one.
        if (outcome.errors) {
          patchState(projectPath, { outlineErrors: outcome.errors });
          failRun(
            `Outline validation failed${outcome.errors.length > 0 ? `: ${outcome.errors.join("; ")}` : ""}`,
          );
        } else {
          failRun(outcome.error);
        }
        return;
      }

      outline = outcome.value;
      reportProgress({
        stage: "proposing",
        completed: outline.pages.length,
        total: outline.pages.length,
        activeUnits: [],
        candidateCount: outline.pages.length,
      });
    }
    if (
      !cachedDiscovery &&
      discoveryIdentity &&
      repositoryKey === await repositoryContentKey(cwd, git, repositoryKeyOptions)
    ) {
      reportProgress({
        stage: "saving",
        completed: 0,
        total: 1,
        activeUnits: ["discovery-cache"],
        candidateCount: outline.pages.length,
      });
      try {
        await writeDiscoveryCache(wikiDir, discoveryIdentity, outline.pages);
      } catch (error) {
        console.error("[outline-run] failed to persist Discovery cache:", error);
      }
    }

    const discoveryWithEvidence =
      preparedRun.kind === "discovery"
        ? await Promise.all(
            outline.pages.map(async (page) => {
              const targetFiles = [...new Set(page.candidate_references.map((ref) => ref.path))].sort();
              const matches = noveltyMatches({
                title: page.title,
                candidateReferences: page.candidate_references,
                map: preparedRun.map,
              });
              const fileHashes = await hashSliceFiles(targetFiles, (path) =>
                readFile(join(cwd, path), "utf8"),
              );
              const areaIds = preparedRun.map.pages
                .filter(
                  (entry) =>
                    roleOf(entry) === "area" &&
                    entry.references.some((path) => targetFiles.includes(path)),
                )
                .map((entry) => entry.id)
                .sort();
              return {
                ...page,
                evidence: {
                  sourceSliceIds: ["discovery"],
                  targetFiles,
                  nearbyPageIds: [...new Set(matches.map((match) => match.pageId))].sort(),
                  areaIds,
                  handoffs: [],
                  evidenceHash: computeScoutEvidenceHash({
                    fileHashes,
                    areaContext: preparedRun.brief.text,
                    nearbyPages: [],
                  }),
                  noveltyMatches: matches,
                },
              };
            }),
          )
        : outline.pages;
    const discoveryCandidates =
      preparedRun.kind === "discovery"
        ? discoveryWithEvidence.filter((page) => !findDuplicate(preparedRun.map, page.title))
        : discoveryWithEvidence;
    const novelPages =
      preparedRun.kind === "discovery"
        ? discoveryCandidates.filter(
            (page) =>
              !activeDecisionFor(getState(projectPath).planningDecisions, page, preparedRun.map),
          )
        : discoveryCandidates;
    const hiddenByDecisions = discoveryCandidates.length - novelPages.length;
    const draftPages = novelPages.map((p) => draftFromProposed(p));
    reportProgress({
      stage: "saving",
      completed: 1,
      total: 1,
      activeUnits: [],
      candidateCount: outline.pages.length,
    });
    if (!stillOurs()) return;
    if (draftPages.length === 0) {
      patchState(projectPath, {
        draftPages,
        outcome: { kind: "no-proposals", gapsConsidered: 0, hiddenByDecisions },
      });
      transitionPhase(projectPath, "summary");
    } else {
      patchState(projectPath, { draftPages, outcome: undefined });
      transitionPhase(projectPath, "review");
    }
  } catch (err) {
    failRun(err instanceof Error ? err.message : String(err));
  } finally {
    stopHeartbeat();
    // Summarising throughput reads and finalises the *current* run's counters,
    // so a superseded pipeline must not close a run it no longer owns.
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
