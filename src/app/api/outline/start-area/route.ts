import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { startAreaPlan } from "@/lib/wiki/outline-ops";
import { handle, HttpError, parseJson } from "@/app/api/http";
import { opResponse } from "../respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  agentId: string;
  /** Optional `--model` selection for the agent CLI (validated server-side). */
  model?: string;
  /** Slug of the Area overview to plan. */
  slug: string;
  cwd?: string;
};

/**
 * POST /api/outline/start-area
 *
 * Kicks off an Area-scoped planning run (COD-71, ADR-0022). The server resolves
 * the Area by its overview slug, derives its non-Documented files from live
 * Coverage, and drives the Area-detail proposal into the shared review workflow.
 * Approved pages generate as children of the Area. 404 if the slug isn't an Area
 * overview; 400 if the Area is fully documented; 409 if a run is in flight.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<Body>(req);
    if (!body.agentId) throw new HttpError(400, "Missing agentId");
    if (!body.slug) throw new HttpError(400, "Missing slug");

    const { cwd, wikiDir } = await resolveAppWikiTarget({ cwd: body.cwd });
    return opResponse(
      await startAreaPlan({
        cwd,
        wikiDir,
        agentId: body.agentId,
        model: body.model,
        slug: body.slug,
      }),
    );
  });
}
