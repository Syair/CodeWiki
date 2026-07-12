import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { startCoveragePlan } from "@/lib/wiki/outline-ops";
import { handle, HttpError, parseJson } from "@/app/api/http";
import { opResponse } from "../respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  agentId: string;
  /** Optional `--model` selection for the agent CLI (validated server-side). */
  model?: string;
  cwd?: string;
  /** Optional cap on how many top Gap-list files to plan. Server clamps it. */
  limit?: number;
};

/**
 * POST /api/outline/start-coverage
 *
 * Kicks off a Coverage-scoped planning run (COD-69, ADR-0029). The server
 * derives the highest-ranked Gap-list files from live Coverage, snapshots them,
 * and drives the outline agent against that set — the same review/approve/batch
 * machinery as /api/outline/start downstream. The body may cap `limit` but
 * never asserts which files or their tiers. 409 if a run is already in flight;
 * 400 if there is nothing to plan.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<Body>(req);
    if (!body.agentId) throw new HttpError(400, "Missing agentId");
    if (body.limit !== undefined && typeof body.limit !== "number") {
      throw new HttpError(400, "limit must be a number");
    }

    const { cwd, wikiDir } = await resolveAppWikiTarget({ cwd: body.cwd });
    return opResponse(
      await startCoveragePlan({
        cwd,
        wikiDir,
        agentId: body.agentId,
        model: body.model,
        limit: body.limit,
      }),
    );
  });
}
