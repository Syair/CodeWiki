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
import { join } from "node:path";
import { collectAgentOutput, invokeAgent, type AgentStatus } from "@/lib/agents";
import { buildSurveyPrompt, buildOutlinePrompt } from "@/lib/wiki/outline-prompts";
import { flagRunbookTitle } from "@/lib/wiki/title-rule";
import { produceAreaOutline, type Invoke } from "@/lib/wiki/code-graph/area-outline";
import {
  extractOutlineJson,
  OutlineSchema,
  type Outline,
} from "@/lib/wiki/outline-schema";
import {
  draftFromProposed,
  getAbortController,
  patchState,
  registerChild,
  setError,
  transitionPhase,
  getState,
} from "@/lib/wiki/outline-state";
import type { PageSummary } from "@/lib/wiki/read";

const SURVEY_FILE = ".survey.md";

async function readPreviousSurvey(wikiDir: string): Promise<string | null> {
  try {
    return await readFile(join(wikiDir, SURVEY_FILE), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    return null;
  }
}

async function writeSurveyFile(wikiDir: string, markdown: string): Promise<void> {
  const dir = wikiDir;
  await mkdir(dir, { recursive: true });
  const path = join(dir, SURVEY_FILE);
  const tmp = `${path}.tmp`;
  await writeFile(tmp, markdown, "utf8");
  await rename(tmp, path);
}

export type RunPipelineOptions = {
  projectPath: string;
  agent: AgentStatus;
  cwd: string;
  /** Wiki output dir (ADR-0023) — where the survey file and clusters land. */
  wikiDir: string;
  existingPages: PageSummary[];
  /** If true, skip the survey and re-run only the outline pass. */
  outlineOnly?: boolean;
  /**
   * ADR-0022 Round 1: bootstrap structure from the code-graph partition (Areas
   * → overview roots) instead of the flat outline agent. Only applies on a
   * fresh wiki (no existing pages). Opt-in until COD-41 validates it.
   */
  useAreaBootstrap?: boolean;
};

/**
 * Runs the survey (unless outlineOnly) + outline agent invocations. Updates
 * state in place. Returns when the pipeline reaches its next stable phase
 * (review on success, error on failure).
 */
export async function runOutlinePipeline(opts: RunPipelineOptions): Promise<void> {
  const { projectPath, agent, cwd, wikiDir, existingPages, outlineOnly, useAreaBootstrap } =
    opts;
  const controller = getAbortController(projectPath);
  if (!controller) throw new Error("No abort controller for outline run");
  const signal = controller.signal;

  try {
    /* Survey pass */
    if (!outlineOnly) {
      transitionPhase(projectPath, "surveying", ["idle", "summary", "error"]);
      const previous = await readPreviousSurvey(wikiDir);
      const surveyPrompt = buildSurveyPrompt({ previousSurvey: previous });
      const surveyChild = invokeAgent(agent, surveyPrompt, { cwd });
      registerChild(projectPath, surveyChild);

      const onChunk = (s: string) => {
        const state = getState(projectPath);
        state.surveyMarkdown += s;
        state.updatedAt = new Date().toISOString();
      };
      const surveyResult = await collectAgentOutput(surveyChild, {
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
    transitionPhase(projectPath, "outlining", ["surveying", "review"]);
    patchState(projectPath, {
      outlineStdout: "",
      outlineAttempt: 1,
      outlineErrors: [],
    });

    const survey = getState(projectPath).surveyMarkdown;

    /* Round-1 area bootstrap (ADR-0022): the code-graph partition is the
       outline. Only on a fresh wiki; opt-in until COD-41 validates it. */
    if (useAreaBootstrap && existingPages.length === 0) {
      const invoke: Invoke = async (prompt) => {
        const child = invokeAgent(agent, prompt, { cwd });
        registerChild(projectPath, child);
        const collected = await collectAgentOutput(child, {
          signal,
          onChunk: (s) => {
            const st = getState(projectPath);
            st.outlineStdout += s;
            st.updatedAt = new Date().toISOString();
          },
        });
        return {
          stdout: collected.stdout,
          code: collected.code ?? 0,
          stderr: collected.stderr ?? "",
        };
      };

      const result = await produceAreaOutline({ cwd, wikiDir, survey, invoke, signal });
      if (signal.aborted) {
        setError(projectPath, "Cancelled");
        return;
      }
      if (!result.ok) {
        setError(projectPath, result.error);
        return;
      }
      const draftPages = result.pages.map((p) => draftFromProposed(p));
      patchState(projectPath, { draftPages });
      transitionPhase(projectPath, "review", ["outlining"]);
      return;
    }

    let attempt = 1;
    let outline: Outline | null = null;
    let lastErrors: string[] = [];

    while (attempt <= 2 && !outline) {
      const prompt = buildOutlinePrompt({
        survey,
        existingPages,
        validationErrors: lastErrors.length > 0 ? lastErrors : undefined,
      });
      patchState(projectPath, { outlineAttempt: attempt });

      const child = invokeAgent(agent, prompt, { cwd });
      registerChild(projectPath, child);
      const collected = await collectAgentOutput(child, {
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
    transitionPhase(projectPath, "review", ["outlining"]);
  } catch (err) {
    setError(
      projectPath,
      err instanceof Error ? err.message : String(err),
    );
  }
}
