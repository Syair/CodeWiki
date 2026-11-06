import { z } from "zod";
import { parseConfirmation } from "@/app/api/confirmation";
import { handle, outcomeResponse, parseBody } from "@/app/api/http-errors";
import { CONFIRM_FROM_THE_PAGE } from "@/lib/wiki/placement/checkout-refusal";
import {
  AgentSelectionFields,
  PageSlugSchema,
  requireProjectTarget,
} from "@/app/api/preamble";
import { requireProjectAgent } from "@/lib/wiki/operations/project-agent";
import { refreshPage } from "@/lib/wiki/refresh/page-refresh";
import { refreshOutcome } from "@/lib/wiki/refresh/refresh-failure";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BodySchema = z.object({
  slug: PageSlugSchema,
  ...AgentSelectionFields,
  /**
   * A human's Missing-evidence confirmation (ADR-0059), re-sent exactly as
   * an `evidence-missing` refusal gave its values and `readAt`.
   */
  confirmation: z.unknown().optional(),
});

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseBody(req, BodySchema);
    const confirmation = parseConfirmation(body.confirmation);
    const target = await requireProjectTarget();
    const agent = await requireProjectAgent(target, body);
    const result = await refreshPage({
      slug: body.slug,
      agent,
      cwd: target.cwd,
      wikiDir: target.wikiDir,
      // The web app acts for the person using it (ADR-0059), the only
      // authority a Missing-evidence confirmation may come from.
      authority: "human",
      ...(confirmation ? { confirmation } : {}),
      abortSignal: req.signal,
    });
    // The web app's human confirms missing evidence in the Page's freshness
    // dialog, the one surface that calls this route (ADR-0059).
    return outcomeResponse(result, refreshOutcome(result, CONFIRM_FROM_THE_PAGE));
  });
}
