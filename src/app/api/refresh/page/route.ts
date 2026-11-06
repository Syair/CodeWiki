import { parseConfirmation } from "@/app/api/confirmation";
import { handle, HttpError, outcomeResponse, parseJson } from "@/app/api/http-errors";
import { requireAgent, requireProjectTarget } from "@/app/api/preamble";
import { isValidSlug } from "@/lib/wiki/store/read";
import { refreshPage } from "@/lib/wiki/refresh/page-refresh";
import { refreshOutcome } from "@/lib/wiki/refresh/refresh-failure";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  slug: string;
  agentId: string;
  model?: string;
  effort?: string;
  /** Target codebase. Must name a *registered* project (409 otherwise). */
  cwd?: string;
  /**
   * A human's Missing-evidence confirmation (ADR-0059), re-sent exactly as
   * an `evidence-missing` refusal gave its values and `readAt`.
   */
  confirmation?: unknown;
};

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseJson<Body>(req);
    if (!body.slug || !isValidSlug(body.slug)) {
      throw new HttpError(400, "A valid Page slug is required");
    }
    if (!body.agentId || typeof body.agentId !== "string") {
      throw new HttpError(400, "Missing agentId");
    }
    const confirmation = parseConfirmation(body.confirmation);
    const target = await requireProjectTarget({ cwd: body.cwd });
    const agent = await requireAgent(target, body);
    const { cwd, wikiDir } = target;
    const result = await refreshPage({
      slug: body.slug,
      agent,
      cwd,
      wikiDir,
      // The web app acts for the person using it (ADR-0059), the only
      // authority a Missing-evidence confirmation may come from.
      authority: "human",
      ...(confirmation ? { confirmation } : {}),
      abortSignal: req.signal,
    });
    return outcomeResponse(result, refreshOutcome(result));
  });
}
