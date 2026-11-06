import { z } from "zod";
import { retryOutlineCategorization } from "@/lib/wiki/planning/planning-ops";
import { handle, parseBody } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import { opResponse } from "../respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({
  agentId: z.string().min(1),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  /** Target codebase. Must name a *registered* project (409 otherwise). */
  cwd: z.string().optional(),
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
 * the "Back to wiki" landing when the pass mints a new shelf. Unlike that
 * route's process-owned run, it runs the pass to completion inside the request.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const { agentId, model, effort, cwd: cwdOverride } = await parseBody(req, Body);
    const { cwd, wikiDir } = await requireProjectTarget({ cwd: cwdOverride });
    return opResponse(
      await retryOutlineCategorization({
        cwd,
        wikiDir,
        agentId,
        model,
        effort,
        signal: req.signal,
        // The Summary retry a person clicked in the web app (ADR-0059).
        authority: "human",
      }),
    );
  });
}
