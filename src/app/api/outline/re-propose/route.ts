import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { reproposeOutline } from "@/lib/wiki/outline-ops";
import { opResponse } from "../respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  agentId: string;
};

/**
 * POST /api/outline/re-propose
 *
 * Re-runs only the Outline agent (not the Survey) using the existing survey
 * markdown. Cheap re-roll for "the proposed pages aren't right" without
 * burning another full Survey pass. ADR-0011 §"Two-agent pipeline".
 */
export async function POST(req: Request) {
  let body: Body;
  try {
    body = (await req.json()) as Body;
  } catch {
    return new Response("Invalid JSON body", { status: 400 });
  }
  if (!body.agentId) return new Response("Missing agentId", { status: 400 });

  const { cwd, wikiDir } = await resolveAppWikiTarget();
  return opResponse(reproposeOutline({ cwd, wikiDir, agentId: body.agentId }));
}
