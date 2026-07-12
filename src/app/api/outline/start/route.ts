import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { startOutline } from "@/lib/wiki/outline-ops";
import { handle, HttpError, parseJson } from "@/app/api/http";
import { opResponse } from "../respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  agentId: string;
  /** Optional `--model` selection for the agent CLI (validated server-side). */
  model?: string;
  cwd?: string;
};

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

    const { cwd, wikiDir } = await resolveAppWikiTarget({ cwd: body.cwd });
    return opResponse(
      await startOutline({ cwd, wikiDir, agentId: body.agentId, model: body.model }),
    );
  });
}
