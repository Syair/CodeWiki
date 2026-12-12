import { z } from "zod";
import { startPlanning } from "@/lib/wiki/planning/planning-ops";
import { FeatureIdSchema } from "@/lib/wiki/feature-map/schema";
import type { PlanningIntent } from "@/lib/wiki/page/page-url";
import type { Same } from "@/lib/wiki/operations/wire-schemas";
import { handle, parseBody } from "@/app/api/http-errors";
import { AgentSelectionFields, requireProjectTarget } from "@/app/api/preamble";
import { opResponse } from "../respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PlanningIntentSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("default") }),
  z.object({ kind: z.literal("coverage") }),
  z.object({ kind: z.literal("area"), slug: z.string().min(1) }),
  z.object({ kind: z.literal("discovery") }),
]);
true satisfies Same<z.infer<typeof PlanningIntentSchema>, PlanningIntent>;

const Body = z.object({
  ...AgentSelectionFields,
  initialFeature: z.strictObject({ featureId: FeatureIdSchema, token: z.string().min(1).max(100) }).optional(),
  intent: PlanningIntentSchema.default({ kind: "default" }),
  /** Clamped by the operation; the wire only has to send a number. */
  scoutBudget: z.number().optional(),
  pageBudget: z.number().optional(),
});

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
    const body = await parseBody(req, Body);
    const { cwd, wikiDir } = await requireProjectTarget(req);
    return opResponse(await startPlanning({ cwd, wikiDir, ...body }));
  });
}
