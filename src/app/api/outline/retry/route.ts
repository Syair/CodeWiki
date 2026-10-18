import { z } from "zod";
import { resolveAppWikiTarget } from "@/lib/wiki/runtime/target";
import { retryOutlinePage } from "@/lib/wiki/planning/planning-ops";
import { handle, HttpError, parseJson } from "@/app/api/http";
import { opResponse } from "../respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({
  agentId: z.string().min(1),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  pageId: z.string().min(1),
});

/**
 * POST /api/outline/retry
 *
 * Re-runs one failed batch page in place. Allowed while phase is "summary"
 * (typical case after partial failure) or "batching".
 */
export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<unknown>(req);
    const parsed = Body.safeParse(body);
    if (!parsed.success) {
      throw new HttpError(400, "Invalid body");
    }
    const { agentId, model, effort, pageId } = parsed.data;

    const { cwd, wikiDir } = await resolveAppWikiTarget();
    return opResponse(
      await retryOutlinePage({ cwd, wikiDir, agentId, model, effort, pageId }),
    );
  });
}
