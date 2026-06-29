import { z } from "zod";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { retryOutlinePage } from "@/lib/wiki/outline-ops";
import { opResponse } from "../respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({
  agentId: z.string().min(1),
  pageId: z.string().min(1),
});

/**
 * POST /api/outline/retry
 *
 * Re-runs one failed batch page in place. Allowed while phase is "summary"
 * (typical case after partial failure) or "batching".
 */
export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return new Response("Invalid JSON body", { status: 400 });
  }
  const parsed = Body.safeParse(body);
  if (!parsed.success) {
    return new Response("Invalid body", { status: 400 });
  }
  const { agentId, pageId } = parsed.data;

  const { cwd, wikiDir } = await resolveAppWikiTarget();
  return opResponse(retryOutlinePage({ cwd, wikiDir, agentId, pageId }));
}
