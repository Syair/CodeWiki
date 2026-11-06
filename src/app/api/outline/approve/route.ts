import { z } from "zod";
import { handle, parseBody } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import { approveOutlineWithBacklog } from "@/lib/wiki/planning/planning-ops";
import { opResponse } from "../respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({
  agentId: z.string().min(1),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  pageIds: z.array(z.string().min(1)).min(1),
  /** Target codebase. Must name a *registered* project (409 otherwise). */
  cwd: z.string().optional(),
});

/**
 * POST /api/outline/approve
 *
 * Accepts the subset of draft pages the user wants to generate, seeds the
 * batch queue, transitions phase → "batching", and kicks off the bounded-
 * concurrency runner. Returns the post-seed snapshot immediately.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const { agentId, model, effort, pageIds, cwd: cwdOverride } = await parseBody(req, Body);
    const { cwd, wikiDir } = await requireProjectTarget({ cwd: cwdOverride });
    return opResponse(
      await approveOutlineWithBacklog({
        cwd,
        wikiDir,
        agentId,
        model,
        effort,
        pageIds,
        // The person who approved these Pages in the web app (ADR-0059).
        authority: "human",
      }),
    );
  });
}
