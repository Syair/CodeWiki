import { z } from "zod";
import { AgentSelectionFields } from "@/app/api/preamble";
import { runRoute } from "@/app/api/run-route";
import { OperationError } from "@/lib/outcome";
import {
  cancelMapRun,
  checkMapRunStart,
  getMapRun,
  startMapRun,
} from "@/lib/wiki/map-generation/map-run";
import { requireProjectAgent } from "@/lib/wiki/operations/project-agent";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * /api/feature-map/generate
 *
 * Starts a Feature map generation run on the project the request names and
 * returns at once. `trigger` is the path the person took: `bootstrap` for a
 * wiki with no Pages, `discovery` for one that has them. Each is refused on
 * the other's wiki, before an Agent is resolved or called.
 *
 * The run stops at a proposal and writes nothing. The write is
 * `/api/feature-map/generate/decision`. DELETE cancels a run in flight, which
 * leaves the map as it was.
 */
export const { POST, GET, DELETE } = runRoute({
  run: { start: startMapRun, get: getMapRun, cancel: cancelMapRun },
  name: "A Feature map generation run",
  body: z.object({ ...AgentSelectionFields, trigger: z.enum(["bootstrap", "discovery"]) }),
  input: async ({ trigger, ...selection }, target) => {
    // Started by the person using the web app, for them.
    const authority = "human" as const;
    const allowed = await checkMapRunStart({ wikiDir: target.wikiDir, authority, trigger });
    if (!allowed.ok) {
      throw new OperationError(allowed.code === "forbidden" ? "forbidden" : "conflict", allowed.message);
    }
    return {
      cwd: target.cwd,
      wikiDir: target.wikiDir,
      agent: await requireProjectAgent(target, selection),
      authority,
      trigger,
    };
  },
});
