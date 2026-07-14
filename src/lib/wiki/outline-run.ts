/**
 * Orchestrates the Survey + Outline agent runs that produce a draft outline.
 *
 * Fire-and-forget — the API route kicks this off and returns 200; the
 * PlanShell polls /api/outline/state to see updates. State mutations are
 * applied as chunks arrive so polling clients see live progress.
 *
 * On success: surveyMarkdown is written to disk at `.codewiki/.survey.md`
 * (so future regen runs and the user have an audit trail), draftPages is
 * populated, phase transitions through surveying → outlining → review.
 *
 * On failure: phase → error, errorMessage holds the human-readable cause.
 * Partial state (e.g. survey done, outline failed) is preserved on the
 * state object so the UI can offer "re-propose" without re-surveying.
 */

import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import type { Agent } from "@/lib/agents";
import { surveyPath } from "@/lib/wiki/layout";
import {
  buildSurveyPrompt,
  buildOutlinePrompt,
  buildCoveragePlanPrompt,
  type CoveragePlanTarget,
} from "@/lib/wiki/outline-prompts";
import { flagRunbookTitle } from "@/lib/wiki/title-rule";
import { bootstrapCodeGraph } from "@/lib/wiki/code-graph/area-outline";
import { deepenArea, type DeepenAreaResult } from "@/lib/wiki/deepen-area";
import {
  extractOutlineJson,
  OutlineSchema,
  type Outline,
} from "@/lib/wiki/outline-schema";
import {
  draftFromProposed,
  getAbortController,
  patchState,
  patchScout,
  setError,
  transitionPhase,
  getState,
} from "@/lib/wiki/outline-state";
import { runScouts, proposeSliceScout, withScoutCache } from "@/lib/wiki/scout-run";
import { scoutCacheDir } from "@/lib/wiki/layout";
import { recordCall } from "@/lib/wiki/token-usage";
import { meteredAgent } from "@/lib/agents";
import { mergeScoutProposals } from "@/lib/wiki/merge-run";
import type { PlanningSlice } from "@/lib/wiki/planning-slices";
import type { PageSummary } from "@/lib/wiki/read";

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
  const tmp = `${path}.tmp`;
  await writeFile(tmp, markdown, "utf8");
  await rename(tmp, path);
}

export type RunPipelineOptions = {
  projectPath: string;
  agent: Agent;
  cwd: string;
  /** Wiki output dir (ADR-0023) — where the survey file and clusters land. */
  wikiDir: string;
  existingPages: PageSummary[];
  /** If true, skip the survey and re-run only the outline pass. */
  outlineOnly?: boolean;
  /**
   * COD-69 (ADR-0029): Coverage-scoped planning. When present, the survey is
   * skipped and the outline pass is driven by {@link buildCoveragePlanPrompt}
   * against this server-derived set of ranked Gap-list files instead of a
   * whole-project survey. Everything downstream (validation retry, title rule,
   * draft → review) is identical.
   */
  coverageTargets?: CoveragePlanTarget[];
  /**
   * ADR-0022 Round 1: bootstrap structure from the code-graph partition (Areas
   * → overview roots) instead of the flat outline agent. Only applies on a
   * fresh wiki (no existing pages). Opt-in until COD-41 validates it.
   */
  useAreaBootstrap?: boolean;
  /**
   * COD-71 (ADR-0022): Area-scoped planning. When present, the survey is skipped
   * and proposals come from the existing Area-detail behavior (`deepenArea`,
   * proposeOnly) scoped to the Area's files, landing in review instead of
   * generating immediately. `targetFiles` is the exact non-Documented target set
   * `startAreaPlan` snapshotted into `PlanningScope` (COD-94) — threaded here so
   * the detail prompt is scoped to the same files that were measured, not a set
   * re-derived (and re-truncated) downstream.
   */
  areaPlan?: { overviewSlug: string; targetFiles?: string[] };
  /**
   * COD-94 (ADR-0031): a coverage planning batch. When present, the survey is
   * skipped and proposals come from scouting these pre-selected Planning slices
   * in bounded waves, then a single merge/synthesis pass — landing in the same
   * review gate. `pageBudget` caps the merged proposals to a reviewable set.
   */
  planningBatch?: { slices: PlanningSlice[]; pageBudget: number };
};

/** Human-readable message for a non-ok Area-detail proposal result. */
function areaPlanErrorMessage(result: DeepenAreaResult): string {
  switch (result.status) {
    case "not-found":
      return "Area overview not found.";
    case "unparseable":
      return "Area overview could not be parsed.";
    case "not-overview":
      return "That page is not an Area overview.";
    case "no-files":
      return "This Area claims no files to plan.";
    case "agent-unavailable":
      return result.error;
    case "propose-failed":
      return `Detail proposal failed: ${result.error}`;
    default:
      return "Area planning failed.";
  }
}

/**
 * Runs the survey (unless outlineOnly) + outline agent invocations. Updates
 * state in place. Returns when the pipeline reaches its next stable phase
 * (review on success, error on failure).
 */
export async function runOutlinePipeline(opts: RunPipelineOptions): Promise<void> {
  const {
    projectPath,
    agent: baseAgent,
    cwd,
    wikiDir,
    existingPages,
    outlineOnly,
    useAreaBootstrap,
    coverageTargets,
    areaPlan,
    planningBatch,
  } = opts;
  const controller = getAbortController(projectPath);
  if (!controller) throw new Error("No abort controller for outline run");
  const signal = controller.signal;

  // Meter every agent call this pipeline makes into the run's *planning* bucket
  // (survey / outline / scouts / merge). Wrapping the port here means each pass
  // downstream stays untouched — it just uses `agent`. Estimated, not billed.
  const agent = meteredAgent(baseAgent, (call) =>
    recordCall(getState(projectPath).tokenUsage.planning, call),
  );

  // A Coverage- or Area-scoped run (COD-69/COD-71/COD-94) has an explicit target
  // set instead of a survey — skip the survey pass, like an outline-only re-roll.
  const skipSurvey =
    outlineOnly ||
    Boolean(coverageTargets) ||
    Boolean(areaPlan) ||
    Boolean(planningBatch);

  try {
    /* Survey pass */
    if (!skipSurvey) {
      transitionPhase(projectPath, "surveying");
      const previous = await readPreviousSurvey(wikiDir);
      const surveyPrompt = buildSurveyPrompt({ previousSurvey: previous });
      const onChunk = (s: string) => {
        const state = getState(projectPath);
        state.surveyMarkdown += s;
        state.updatedAt = new Date().toISOString();
      };
      const surveyResult = await agent.invoke(surveyPrompt, {
        cwd,
        signal,
        onChunk,
      });
      if (signal.aborted) {
        setError(projectPath, "Cancelled");
        return;
      }
      if (surveyResult.code !== 0) {
        setError(
          projectPath,
          `Survey agent exited with code ${surveyResult.code}${surveyResult.stderr ? `: ${surveyResult.stderr.trim()}` : ""}`,
        );
        return;
      }
      const survey = getState(projectPath).surveyMarkdown.trim();
      if (!survey) {
        setError(projectPath, "Survey agent produced no output");
        return;
      }
      await writeSurveyFile(wikiDir, survey);
      patchState(projectPath, { surveyDone: true });
    }

    /* Outline pass */
    transitionPhase(projectPath, "outlining");
    patchState(projectPath, {
      outlineStdout: "",
      outlineAttempt: 1,
      outlineErrors: [],
    });

    const survey = getState(projectPath).surveyMarkdown;

    /* Area-scoped plan (COD-71): reuse the existing Area-detail proposal
       (deepenArea, proposeOnly) and land the proposals in review instead of
       generating immediately. The op has already set state.areaPlan (parentId,
       title) + coverageScope; here we only produce the draft proposals. */
    if (areaPlan) {
      const result = await deepenArea({
        cwd,
        wikiDir,
        slug: areaPlan.overviewSlug,
        resolveAgent: () => ({ ok: true, agent }),
        proposeOnly: true,
        targetFiles: areaPlan.targetFiles,
      });
      if (signal.aborted) {
        setError(projectPath, "Cancelled");
        return;
      }
      if (result.status !== "ok") {
        setError(projectPath, areaPlanErrorMessage(result));
        return;
      }
      const draftPages = result.proposed.map((p) => draftFromProposed(p));
      patchState(projectPath, { draftPages });
      transitionPhase(projectPath, "review");
      return;
    }

    /* Coverage planning batch (COD-94, ADR-0031): scout the pre-selected slices
       in bounded waves, tracking per-slice progress in scouts[], then one merge
       pass produces the draft proposals. Reuses the review gate downstream. */
    if (planningBatch) {
      patchState(projectPath, {
        scouts: planningBatch.slices.map((s) => ({
          sliceId: s.id,
          kind: s.kind,
          areaTitles: s.areaTitles,
          status: "queued" as const,
        })),
      });

      const { results } = await runScouts({
        slices: planningBatch.slices,
        agent,
        cwd,
        signal,
        // Reuse prior proposals for slices whose scoped files are byte-identical
        // (COD-94): a replan on an unchanged repo skips the per-slice agent call.
        propose: withScoutCache(proposeSliceScout, { dir: scoutCacheDir(wikiDir) }),
        onProgress: (p) => {
          if (p.status === "running") patchScout(projectPath, p.sliceId, { status: "running" });
          else if (p.status === "done")
            patchScout(projectPath, p.sliceId, { status: "done", candidates: p.candidates });
          else patchScout(projectPath, p.sliceId, { status: "failed", error: p.error });
        },
      });
      if (signal.aborted) {
        setError(projectPath, "Cancelled");
        return;
      }

      const merged = await mergeScoutProposals({
        scouts: results,
        existingTitles: existingPages.map((p) => p.title),
        agent,
        pageBudget: planningBatch.pageBudget,
        cwd,
        signal,
      });
      if (signal.aborted) {
        setError(projectPath, "Cancelled");
        return;
      }
      if (!merged.ok) {
        setError(projectPath, `Merge failed: ${merged.error}`);
        return;
      }

      const draftPages = merged.pages.map((p) => draftFromProposed(p));
      patchState(projectPath, { draftPages });
      transitionPhase(projectPath, "review");
      return;
    }

    /* Round-1 area bootstrap (ADR-0022): the code-graph partition is the
       outline. Only on a fresh wiki; opt-in until COD-41 validates it. */
    if (useAreaBootstrap && existingPages.length === 0) {
      const result = await bootstrapCodeGraph({
        cwd,
        wikiDir,
        survey,
        agent,
        signal,
        onChunk: (s) => {
          const st = getState(projectPath);
          st.outlineStdout += s;
          st.updatedAt = new Date().toISOString();
        },
      });
      if (signal.aborted) {
        setError(projectPath, "Cancelled");
        return;
      }
      if (!result.ok) {
        setError(projectPath, result.error);
        return;
      }
      const draftPages = result.pages.map((p) => draftFromProposed(p));
      // Mark the run so batch completion categorizes the approved Area
      // overviews once they exist on disk with ids (ADR-0032).
      patchState(projectPath, { draftPages, areaBootstrap: true });
      transitionPhase(projectPath, "review");
      return;
    }

    let attempt = 1;
    let outline: Outline | null = null;
    let lastErrors: string[] = [];

    while (attempt <= 2 && !outline) {
      const validationErrors = lastErrors.length > 0 ? lastErrors : undefined;
      const prompt = coverageTargets
        ? buildCoveragePlanPrompt({
            targets: coverageTargets,
            existingPages,
            validationErrors,
          })
        : buildOutlinePrompt({ survey, existingPages, validationErrors });
      patchState(projectPath, { outlineAttempt: attempt });

      const collected = await agent.invoke(prompt, {
        cwd,
        signal,
        onChunk: (s) => {
          const state = getState(projectPath);
          state.outlineStdout += s;
          state.updatedAt = new Date().toISOString();
        },
      });

      if (signal.aborted) {
        setError(projectPath, "Cancelled");
        return;
      }
      if (collected.code !== 0) {
        setError(
          projectPath,
          `Outline agent exited with code ${collected.code}${collected.stderr ? `: ${collected.stderr.trim()}` : ""}`,
        );
        return;
      }

      const json = extractOutlineJson(collected.stdout);
      if (!json) {
        lastErrors = ["Could not extract a JSON block from the outline agent's output."];
        patchState(projectPath, { outlineErrors: lastErrors });
        attempt++;
        continue;
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(json);
      } catch (err) {
        lastErrors = [
          `Outline JSON failed to parse: ${err instanceof Error ? err.message : String(err)}`,
        ];
        patchState(projectPath, { outlineErrors: lastErrors });
        attempt++;
        continue;
      }

      const parsed = OutlineSchema.safeParse(parsedJson);
      if (!parsed.success) {
        lastErrors = parsed.error.issues.map(
          (i) => `${i.path.join(".") || "<root>"}: ${i.message}`,
        );
        patchState(projectPath, { outlineErrors: lastErrors });
        attempt++;
        continue;
      }

      // Topic-noun title rule (ADR-0022, COD-35): reject runbook titles so the
      // agent retries with topic nouns instead of process/how-to phrasing.
      const titleIssues = parsed.data.pages
        .map((p) => {
          const reason = flagRunbookTitle(p.title);
          return reason ? `title "${p.title}": ${reason}` : null;
        })
        .filter((x): x is string => x !== null);
      if (titleIssues.length > 0) {
        lastErrors = titleIssues;
        patchState(projectPath, { outlineErrors: lastErrors });
        attempt++;
        continue;
      }

      outline = parsed.data;
    }

    if (!outline) {
      setError(
        projectPath,
        `Outline validation failed${lastErrors.length > 0 ? `: ${lastErrors.join("; ")}` : ""}`,
      );
      return;
    }

    const draftPages = outline.pages.map((p) => draftFromProposed(p));
    patchState(projectPath, { draftPages });
    transitionPhase(projectPath, "review");
  } catch (err) {
    setError(
      projectPath,
      err instanceof Error ? err.message : String(err),
    );
  }
}
