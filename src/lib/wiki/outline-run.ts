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
import { invokeAgent, type AgentStatus } from "@/lib/agents";
import { WIKI_DIR } from "@/lib/wiki/read";
import { buildSurveyPrompt, buildOutlinePrompt } from "@/lib/wiki/outline-prompts";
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

function collect(
  child: ReturnType<typeof invokeAgent>,
  signal: AbortSignal,
  onChunk: (s: string) => void,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (b: Buffer) => {
      const s = b.toString("utf8");
      stdout += s;
      onChunk(s);
    });
    child.stderr.on("data", (b: Buffer) => {
      stderr += b.toString("utf8");
    });
    child.on("error", (err) => {
      signal.removeEventListener("abort", onAbort);
      reject(err);
    });
    child.on("close", (code) => {
      signal.removeEventListener("abort", onAbort);
      resolve({ stdout, stderr, code });
    });
  });
}

async function readPreviousSurvey(cwd: string): Promise<string | null> {
  try {
    return await readFile(join(cwd, WIKI_DIR, SURVEY_FILE), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    return null;
  }
}

async function writeSurveyFile(cwd: string, markdown: string): Promise<void> {
  const dir = join(cwd, WIKI_DIR);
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
  existingPages: PageSummary[];
  /** If true, skip the survey and re-run only the outline pass. */
  outlineOnly?: boolean;
};

/**
 * Runs the survey (unless outlineOnly) + outline agent invocations. Updates
 * state in place. Returns when the pipeline reaches its next stable phase
 * (review on success, error on failure).
 */
export async function runOutlinePipeline(opts: RunPipelineOptions): Promise<void> {
  const { projectPath, agent, cwd, existingPages, outlineOnly } = opts;
  const controller = getAbortController(projectPath);
  if (!controller) throw new Error("No abort controller for outline run");
  const signal = controller.signal;

  try {
    /* Survey pass */
    if (!outlineOnly) {
      transitionPhase(projectPath, "surveying", ["idle", "summary", "error"]);
      const previous = await readPreviousSurvey(cwd);
      const surveyPrompt = buildSurveyPrompt({ previousSurvey: previous });
      const surveyChild = invokeAgent(agent, surveyPrompt, { cwd });
      registerChild(projectPath, surveyChild);

      const onChunk = (s: string) => {
        const state = getState(projectPath);
        state.surveyMarkdown += s;
        state.updatedAt = new Date().toISOString();
      };
      const surveyResult = await collect(surveyChild, signal, onChunk);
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
      await writeSurveyFile(cwd, survey);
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
      const collected = await collect(child, signal, (s) => {
        const state = getState(projectPath);
        state.outlineStdout += s;
        state.updatedAt = new Date().toISOString();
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
