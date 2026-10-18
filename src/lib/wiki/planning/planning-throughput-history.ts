import { readFile } from "node:fs/promises";
import { planningRunHistoryPath } from "@/lib/wiki/runtime/layout";
import type { PlanningRunSummary } from "./planning-throughput";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { ensureWikiCacheDir } from "@/lib/wiki/runtime/wiki-dir-hygiene";

export const PLANNING_RUN_HISTORY_LIMIT = 20;

function isSummary(value: unknown): value is PlanningRunSummary {
  if (!value || typeof value !== "object") return false;
  const summary = value as Partial<PlanningRunSummary>;
  return (
    typeof summary.runId === "string" &&
    typeof summary.startedAt === "string" &&
    typeof summary.finishedAt === "string" &&
    (summary.status === "completed" ||
      summary.status === "failed" ||
      summary.status === "cancelled") &&
    typeof summary.elapsedMs === "number"
  );
}

export async function readPlanningRunHistory(
  wikiDir: string,
): Promise<PlanningRunSummary[]> {
  try {
    const parsed = JSON.parse(await readFile(planningRunHistoryPath(wikiDir), "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isSummary).slice(0, PLANNING_RUN_HISTORY_LIMIT);
  } catch {
    return [];
  }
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
  const path = planningRunHistoryPath(wikiDir);
  const history = await readPlanningRunHistory(wikiDir);
  const summary = preserveTerminalStatus(
    incoming,
    history.find((item) => item.runId === incoming.runId),
  );
  const next = [summary, ...history.filter((item) => item.runId !== summary.runId)]
    .sort((a, b) => b.finishedAt.localeCompare(a.finishedAt))
    .slice(0, PLANNING_RUN_HISTORY_LIMIT);
  await ensureWikiCacheDir(wikiDir);
  await atomicReplace(path, JSON.stringify(next, null, 2));
  return next;
}
