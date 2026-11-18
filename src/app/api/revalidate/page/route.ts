import { z } from "zod";
import { ConfirmationField } from "@/app/api/confirmation";
import { handle, outcomeResponse, parseBody } from "@/app/api/http-errors";
import { CONFIRM_FROM_THE_PAGE } from "@/lib/wiki/placement/checkout-refusal";
import { requireProjectTarget } from "@/app/api/preamble";
import { revalidatePageOp } from "@/lib/wiki/operations/operations";
import { revalidationOutcome } from "@/lib/wiki/refresh/refresh-failure";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BodySchema = z.object({
  /** The Page's slug or immutable id. */
  slug: z.string().min(1),
  /**
   * A human's Missing-evidence confirmation, re-sent exactly as
   * an `evidence-missing` refusal gave its values and `readAt`.
   */
  confirmation: ConfirmationField,
});

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseBody(req, BodySchema);
    const { confirmation } = body;
    const target = await requireProjectTarget(req);
    const result = await revalidatePageOp(target, body.slug, {
      // The web app acts for the person using it, the only
      // authority a Missing-evidence confirmation may come from.
      authority: "human",
      ...(confirmation ? { confirmation } : {}),
    });
    // The web app's human confirms missing evidence in the Page's freshness
    // dialog, the one surface that calls this route.
    return outcomeResponse(result, revalidationOutcome(result, CONFIRM_FROM_THE_PAGE));
  });
}
