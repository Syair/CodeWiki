import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { planningRunHistoryPath } from "./layout";
import type { PlanningRunSummary } from "./planning-throughput";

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

export async function upsertPlanningRunHistory(
  wikiDir: string,
  summary: PlanningRunSummary,
): Promise<void> {
  const path = planningRunHistoryPath(wikiDir);
  const history = await readPlanningRunHistory(wikiDir);
  const next = [summary, ...history.filter((item) => item.runId !== summary.runId)]
    .sort((a, b) => b.finishedAt.localeCompare(a.finishedAt))
    .slice(0, PLANNING_RUN_HISTORY_LIMIT);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(tmp, JSON.stringify(next, null, 2), "utf8");
  await rename(tmp, path);
}
