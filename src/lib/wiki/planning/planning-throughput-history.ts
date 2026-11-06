import { z, type ZodType } from "zod";
import { planningRunHistoryLockDir, planningRunHistoryPath } from "@/lib/wiki/store/layout";
import type { PlanningRunSummary } from "./planning-throughput";
import { lenientArray, persistedState } from "@/lib/wiki/store/versioned-artifact";
import { ensureWikiCacheDir } from "@/lib/wiki/store/wiki-dir-hygiene";

export const PLANNING_RUN_HISTORY_LIMIT = 20;

/** The fields every reader of a summary relies on; the counters pass through. */
const SummarySchema = z.looseObject({
  runId: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  status: z.enum(["completed", "failed", "cancelled"]),
  elapsedMs: z.number(),
}) as unknown as ZodType<PlanningRunSummary>;

const RunsSchema = lenientArray(SummarySchema).transform((runs) =>
  runs.slice(0, PLANNING_RUN_HISTORY_LIMIT),
);

type RunHistoryFile = { runs: PlanningRunSummary[] };

function historyState(wikiDir: string) {
  return persistedState<RunHistoryFile>({
    path: planningRunHistoryPath(wikiDir),
    version: 1,
    schema: z.object({ runs: RunsSchema }),
    // The file was a bare array of summaries before it was versioned.
    legacy: z.array(z.unknown()).pipe(RunsSchema).transform((runs) => ({ runs })),
    empty: () => ({ runs: [] }),
    lockDir: planningRunHistoryLockDir(wikiDir),
    ensureDir: () => ensureWikiCacheDir(wikiDir),
  });
}

export async function readPlanningRunHistory(
  wikiDir: string,
): Promise<PlanningRunSummary[]> {
  return (await historyState(wikiDir).read()).runs;
}

/**
 * A cancellation is a decision the user made about this run; "completed" is
 * only ever *inferred* (`inferPlanningRunStatus`). So once a runId is on record
 * as cancelled it stays cancelled, however many later reporters close the same
 * run out.
 *
 * The path that needs this: cancelling during `batching` persists `cancelled`
 * immediately, and `runBatch` then finishes draining its SIGTERMed children and
 * persists the same runId again. If any page had already landed, the inference
 * reads a partly-successful batch and says "completed" — and because this upsert
 * dedups by runId, that would replace the cancellation with it. The later
 * summary's counters are the more complete ones and are kept; only the status is
 * held down.
 */
function preserveTerminalStatus(
  summary: PlanningRunSummary,
  prior: PlanningRunSummary | undefined,
): PlanningRunSummary {
  if (!prior || prior.status !== "cancelled" || summary.status !== "completed") {
    return summary;
  }
  return { ...summary, status: "cancelled" };
}

/** Appends `incoming` and returns the history as it now stands on disk. */
export async function upsertPlanningRunHistory(
  wikiDir: string,
  incoming: PlanningRunSummary,
): Promise<PlanningRunSummary[]> {
  const { runs } = await historyState(wikiDir).update(({ runs: history }) => {
    const summary = preserveTerminalStatus(
      incoming,
      history.find((item) => item.runId === incoming.runId),
    );
    return {
      runs: [summary, ...history.filter((item) => item.runId !== summary.runId)]
        .sort((a, b) => b.finishedAt.localeCompare(a.finishedAt))
        .slice(0, PLANNING_RUN_HISTORY_LIMIT),
    };
  });
  return runs;
}
