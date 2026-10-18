import { z } from "zod";
import { resolveAppWikiTarget } from "@/lib/wiki/runtime/target";
import { retryOutlineCategorization } from "@/lib/wiki/planning/planning-ops";
import { handle, HttpError, parseJson } from "@/app/api/http";
import { opResponse } from "../respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({
  agentId: z.string().min(1),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
});

/**
 * POST /api/outline/categorize
 *
 * Re-runs the Category pass for a finished run whose pass failed — the recovery
 * for a rollup that lost its Agent to a busy provider after the Pages had
 * already landed (ADR-0032). Allowed only from `summary`.
 *
 * Distinct from `/api/categorize`, which categorizes a wiki with no run in
 * view: this one is run-scoped, so it clears the Summary's notice and re-points
 * the "Back to wiki" landing when the pass mints a new shelf. Like that route,
 * it runs the pass to completion inside the request.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const parsed = Body.safeParse(await parseJson<unknown>(req));
    if (!parsed.success) throw new HttpError(400, "Invalid body");
    const { agentId, model, effort } = parsed.data;

    const { cwd, wikiDir } = await resolveAppWikiTarget();
    return opResponse(
      await retryOutlineCategorization({
        cwd,
        wikiDir,
        agentId,
        model,
        effort,
        signal: req.signal,
      }),
    );
  });
}
