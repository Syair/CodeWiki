/**
 * Browser transport for the State chart enhancement run
 * (`/api/feature-map/enhance`) and for the reviewer's decision on the Page
 * change it proposes.
 */

import { agentSelectionBody } from "@/lib/agents/agents-client";
import type { AgentSelection } from "@/lib/agents/preferences";
import { postJson, type ActionResult } from "@/lib/http/action-result";
import { createRunClient } from "@/lib/runs/run-client";
import type { ChartEnhancementSnapshot } from "./chart-enhancement";

export type ChartEnhancementStart = {
  selection: AgentSelection;
  pageId: string;
} & (
  | {
      featureId: string;
      /** The pending chart link's description: which chart the Feature waits for. */
      description: string;
    }
  /** A chart the Page holds, to update where its evidence moved. */
  | { chartId: string }
);

export const chartEnhancementClient = createRunClient<ChartEnhancementSnapshot, ChartEnhancementStart>(
  "/api/feature-map/enhance",
  ({ selection, ...target }) => ({ ...agentSelectionBody(selection), ...target }),
);

/** What an approved enhancement wrote, and how linking the chart to its Feature went. */
export type ChartEnhancementWritten = {
  page: { id: string; slug: string; title: string; url: string };
  binding: { state: "bound" } | { state: "failed"; message: string; retry: string };
};

const DECISION = "/api/feature-map/enhance/decision";

/** Write the Page change of run `runId`. `revision` is the Page revision the diff was shown against. */
export function approveChartEnhancement(
  runId: string,
  revision: string,
): Promise<ActionResult<ChartEnhancementWritten>> {
  return postJson<ChartEnhancementWritten>(DECISION, { decision: "approve", runId, revision }, { cache: "no-store" });
}

/** Drop the proposal of run `runId`. The Page is as it was. */
export function discardChartEnhancement(runId: string): Promise<ActionResult<{ discarded: boolean }>> {
  return postJson<{ discarded: boolean }>(DECISION, { decision: "discard", runId }, { cache: "no-store" });
}
