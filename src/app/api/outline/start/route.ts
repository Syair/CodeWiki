import { startPlanning } from "@/lib/wiki/planning/planning-ops";
import type { PlanningIntent } from "@/lib/wiki/page/page-url";
import { handle, HttpError, parseJson } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import { opResponse } from "../respond";
import { z } from "zod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  agentId: string;
  /** Optional `--model` selection for the agent CLI (validated server-side). */
  model?: string;
  /** Optional model-specific effort selection (validated server-side). */
  effort?: string;
  /** Target codebase. Must name a *registered* project (409 otherwise). */
  cwd?: string;
  intent?: PlanningIntent;
  scoutBudget?: number;
  pageBudget?: number;
};

const PlanningIntentSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("default") }),
  z.object({ kind: z.literal("coverage") }),
  z.object({ kind: z.literal("area"), slug: z.string().min(1) }),
  z.object({ kind: z.literal("discovery") }),
]);

/**
 * POST /api/outline/start
 *
 * Kicks off the survey + outline pipeline for the current project. Returns
 * the initial state snapshot immediately; clients poll /api/outline/state
 * (every ~1s) to watch the survey markdown stream in and the draft pages
 * populate when the outline agent finishes. 409 if a run is already in flight.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<Body>(req);
    if (!body.agentId) throw new HttpError(400, "Missing agentId");
    const intent = PlanningIntentSchema.safeParse(body.intent ?? { kind: "default" });
    if (!intent.success) throw new HttpError(400, "Invalid Planning intent");

    const { cwd, wikiDir } = await requireProjectTarget({ cwd: body.cwd });
    return opResponse(
      await startPlanning({
        cwd,
        wikiDir,
        agentId: body.agentId,
        model: body.model,
        effort: body.effort,
        intent: intent.data,
        scoutBudget: body.scoutBudget,
        pageBudget: body.pageBudget,
      }),
    );
  });
}
