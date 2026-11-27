import { z } from "zod";
import { AgentSelectionFields } from "@/app/api/preamble";
import { runRoute } from "@/app/api/run-route";
import { OperationError } from "@/lib/outcome";
import {
  cancelChartEnhancement,
  getChartEnhancement,
  resolveChartEnhancement,
  resolveChartUpdate,
  startChartEnhancement,
  type ChartEnhancementAsk,
} from "@/lib/wiki/map-generation/chart-enhancement";
import { requireProjectAgent } from "@/lib/wiki/operations/project-agent";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * /api/feature-map/enhance
 *
 * Starts a State chart enhancement: an Agent adds the chart one Feature is
 * waiting for to one Page the wiki holds, or updates a chart a Page holds
 * whose transitions rest on Stale or Broken evidence. The body names the Page
 * and either the Feature and the pending link's description, or the chart id;
 * each is checked against the wiki before an Agent is resolved.
 *
 * The run stops at a proposal and writes nothing. The write is
 * `/api/feature-map/enhance/decision`.
 */
export const { POST, GET, DELETE } = runRoute({
  run: { start: startChartEnhancement, get: getChartEnhancement, cancel: cancelChartEnhancement },
  name: "A State chart enhancement",
  body: z
    .object({
      ...AgentSelectionFields,
      pageId: z.string().min(1),
      featureId: z.string().min(1).optional(),
      description: z.string().min(1).optional(),
      chartId: z.string().min(1).optional(),
    })
    .refine(
      (body) => (body.chartId === undefined) === (body.featureId !== undefined && body.description !== undefined),
      "Name either a chart id to update, or a Feature and the description of the chart it waits for.",
    ),
  input: async ({ pageId, featureId, description, chartId, ...selection }, target) => {
    // Started by the person using the web app, for them.
    const authority = "human" as const;
    const ask: ChartEnhancementAsk = chartId !== undefined ? { chartId } : { featureId: featureId!, description: description! };
    const resolved =
      "chartId" in ask
        ? await resolveChartUpdate({ cwd: target.cwd, wikiDir: target.wikiDir, pageId, chartId: ask.chartId })
        : await resolveChartEnhancement({ wikiDir: target.wikiDir, authority, pageId, ...ask });
    if (!resolved.ok) throw new OperationError(resolved.code, resolved.message);
    return {
      cwd: target.cwd,
      wikiDir: target.wikiDir,
      agent: await requireProjectAgent(target, selection),
      authority,
      pageId,
      ...ask,
    };
  },
});
