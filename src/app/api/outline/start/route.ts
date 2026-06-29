import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { startOutline } from "@/lib/wiki/outline-ops";
import { opResponse } from "../respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  agentId: string;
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
  let body: Body;
  try {
    body = (await req.json()) as Body;
  } catch {
    return new Response("Invalid JSON body", { status: 400 });
  }
  if (!body.agentId) return new Response("Missing agentId", { status: 400 });

  const { cwd, wikiDir } = await resolveAppWikiTarget({ cwd: body.cwd });
  return opResponse(await startOutline({ cwd, wikiDir, agentId: body.agentId }));
}
