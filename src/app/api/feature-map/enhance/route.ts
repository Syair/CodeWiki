import { z } from "zod";
import { AgentSelectionFields } from "@/app/api/preamble";
import { runRoute } from "@/app/api/run-route";
import { OperationError } from "@/lib/outcome";
import {
  cancelChartEnhancement,
  getChartEnhancement,
  resolveChartEnhancement,
  startChartEnhancement,
} from "@/lib/wiki/map-generation/chart-enhancement";
import { requireProjectAgent } from "@/lib/wiki/operations/project-agent";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * /api/feature-map/enhance
 *
 * Starts a State chart enhancement: an Agent adds the chart one Feature is
 * waiting for to one Page the wiki holds. The body names the Page, the
 * Feature and the pending link's description, all of which are checked
 * against the wiki before an Agent is resolved.
 *
 * The run stops at a proposal and writes nothing. The write is
 * `/api/feature-map/enhance/decision`.
 */
export const { POST, GET, DELETE } = runRoute({
  run: { start: startChartEnhancement, get: getChartEnhancement, cancel: cancelChartEnhancement },
  name: "A State chart enhancement",
  body: z.object({
    ...AgentSelectionFields,
    pageId: z.string().min(1),
    featureId: z.string().min(1),
    description: z.string().min(1),
  }),
  input: async ({ pageId, featureId, description, ...selection }, target) => {
    // Started by the person using the web app, for them.
    const authority = "human" as const;
    const resolved = await resolveChartEnhancement({
      wikiDir: target.wikiDir,
      authority,
      pageId,
      featureId,
      description,
    });
    if (!resolved.ok) throw new OperationError(resolved.code, resolved.message);
    return {
      cwd: target.cwd,
      wikiDir: target.wikiDir,
      agent: await requireProjectAgent(target, selection),
      authority,
      pageId,
      featureId,
      description,
    };
  },
});
