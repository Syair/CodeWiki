import { z } from "zod";
import { handle, parseBody } from "@/app/api/http-errors";
import { AgentSelectionFields, requireProjectTarget } from "@/app/api/preamble";
import { approveOutlineWithBacklog } from "@/lib/wiki/planning/planning-ops";
import { opResponse } from "../respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({
  ...AgentSelectionFields,
  pageIds: z.array(z.string().min(1)).min(1),
  reviewRevision: z.string().regex(/^[0-9a-f]{64}$/),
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
    const { agentId, model, effort, pageIds, reviewRevision } = await parseBody(req, Body);
    const { cwd, wikiDir } = await requireProjectTarget(req);
    return opResponse(
      await approveOutlineWithBacklog({
        cwd,
        wikiDir,
        agentId,
        model,
        effort,
        pageIds,
        reviewRevision,
        // The person who approved these Pages in the web app.
        authority: "human",
      }),
    );
  });
}
