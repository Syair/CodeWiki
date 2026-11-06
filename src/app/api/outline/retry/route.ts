import { z } from "zod";
import { retryOutlinePage } from "@/lib/wiki/planning/planning-ops";
import { handle, parseBody } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import { opResponse } from "../respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({
  agentId: z.string().min(1),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  pageId: z.string().min(1),
  /** Target codebase. Must name a *registered* project (409 otherwise). */
  cwd: z.string().optional(),
});

/**
 * POST /api/outline/retry
 *
 * Re-runs one failed batch page in place. Allowed while phase is "summary"
 * (typical case after partial failure) or "batching".
 */
export async function POST(req: Request) {
  return handle(async () => {
    const { agentId, model, effort, pageId, cwd: cwdOverride } = await parseBody(req, Body);
    const { cwd, wikiDir } = await requireProjectTarget({ cwd: cwdOverride });
    return opResponse(
      // The person who clicked the retry in the web app (ADR-0059).
      await retryOutlinePage({ cwd, wikiDir, agentId, model, effort, pageId, authority: "human" }),
    );
  });
}
