import { reproposePlanning } from "@/lib/wiki/planning/planning-ops";
import { z } from "zod";
import { handle, parseBody } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import { opResponse } from "../respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({
  agentId: z.string().min(1),
  /** Optional `--model` selection for the agent CLI (validated server-side). */
  model: z.string().optional(),
  effort: z.string().optional(),
  /** Target codebase. Must name a *registered* project (409 otherwise). */
  cwd: z.string().optional(),
});

/**
 * POST /api/outline/re-propose
 *
 * Re-runs only the Outline agent (not the Survey) using the existing survey
 * markdown. Cheap re-roll for "the proposed pages aren't right" without
 * burning another full Survey pass. ADR-0011 §"Two-agent pipeline".
 */
export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseBody(req, Body);
    const { cwd, wikiDir } = await requireProjectTarget({ cwd: body.cwd });
    return opResponse(
      await reproposePlanning({
        cwd,
        wikiDir,
        agentId: body.agentId,
        model: body.model,
        effort: body.effort,
      }),
    );
  });
}
