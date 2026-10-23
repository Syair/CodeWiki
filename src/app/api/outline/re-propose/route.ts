import { resolveAppWikiTarget } from "@/lib/wiki/runtime/target";
import { reproposePlanning } from "@/lib/wiki/planning/planning-ops";
import { handle, HttpError, parseJson } from "@/app/api/http";
import { opResponse } from "../respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  agentId: string;
  /** Optional `--model` selection for the agent CLI (validated server-side). */
  model?: string;
  effort?: string;
};

/**
 * POST /api/outline/re-propose
 *
 * Re-runs only the Outline agent (not the Survey) using the existing survey
 * markdown. Cheap re-roll for "the proposed pages aren't right" without
 * burning another full Survey pass. ADR-0011 §"Two-agent pipeline".
 */
export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<Body>(req);
    if (!body.agentId) throw new HttpError(400, "Missing agentId");

    const { cwd, wikiDir } = await resolveAppWikiTarget();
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
