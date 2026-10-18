/**
 * The one telemetry sink a project's Agents report through (COD-172).
 *
 * Every pipeline used to build its own: wrap the Agent it was handed in
 * `meteredAgent`, record the call into a token bucket it picked, then hand the
 * same call to the throughput log with a stage supplied out of band. The stage
 * is on the invocation already — `AgentAttribution` (COD-106) — so the sink can
 * read it rather than be told, and one sink serves every lane.
 *
 * Cost splits on that stage: `generation` is what a user waits for a Page to
 * appear; everything else is planning overhead. Page invocations label
 * themselves now, so nothing here needs a caller-supplied fallback.
 */

import type { AgentCall } from "@/lib/agents/metered";
import { currentRunId, getState } from "@/lib/wiki/planning/outline-state";
import { invocationRecordFromCall } from "@/lib/wiki/planning/planning-throughput";
import { recordPlanningThroughput } from "@/lib/wiki/planning/planning-throughput-service";
import { recordCall } from "./token-usage";

export type ProjectAgentTelemetry = {
  /** Pass as the resolution policy's `onCall`. */
  onCall: (call: AgentCall, agent: { id: string; model: string | null }) => void;
  /**
   * Bill only while `runId` is still the project's current run.
   *
   * A pipeline is resolved before its run identity exists, and cancellation is
   * what makes the gap wide: cancel aborts the signal, the user starts a fresh
   * plan, and only then does the SIGTERMed call resolve. Without this, a
   * superseded run's draining children bill the new run. Unset ⇒ bill always,
   * which is right for a one-shot operation that has no run to be superseded.
   */
  ownedBy: (runId: number) => void;
};

export function createProjectAgentTelemetry(input: {
  projectPath: string;
}): ProjectAgentTelemetry {
  let owner: number | undefined;
  return {
    ownedBy(runId) {
      owner = runId;
    },
    onCall(call, agent) {
      if (owner !== undefined && currentRunId(input.projectPath) !== owner) return;
      const state = getState(input.projectPath);
      const stage = call.attribution?.stage;
      recordCall(
        stage === "generation" ? state.tokenUsage.generation : state.tokenUsage.planning,
        call,
      );
      recordPlanningThroughput(input.projectPath, {
        kind: "invocation",
        record: invocationRecordFromCall({
          call,
          agent,
          ...(call.attribution?.speculative ? { speculative: true } : {}),
        }),
      });
    },
  };
}
