import { getState, terminalPlanningThroughput } from "./outline-state";
import type { PlanningRunStatus, PlanningRunSummary } from "./planning-throughput";
import { upsertPlanningRunHistory } from "./planning-throughput-history";

function inferredStatus(projectPath: string): Exclude<PlanningRunStatus, "running"> {
  const state = getState(projectPath);
  if (state.errorMessage === "Cancelled") return "cancelled";
  if (state.phase === "error") return "failed";
  if (
    state.batch.length > 0 &&
    state.batch.every(
      (page) => page.status === "failed" && page.error === "Cancelled by user",
    )
  ) {
    return "cancelled";
  }
  return "completed";
}

export async function persistPlanningThroughput(input: {
  projectPath: string;
  wikiDir: string;
  status?: Exclude<PlanningRunStatus, "running">;
}): Promise<PlanningRunSummary> {
  const summary = terminalPlanningThroughput(
    input.projectPath,
    input.status ?? inferredStatus(input.projectPath),
  );
  await upsertPlanningRunHistory(input.wikiDir, summary);
  return summary;
}
