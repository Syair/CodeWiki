import { z } from "zod";
import { parseConfirmation } from "@/app/api/confirmation";
import { handle, outcomeResponse, parseBody } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import { revalidatePageOp } from "@/lib/wiki/operations/operations";
import { revalidationOutcome } from "@/lib/wiki/refresh/refresh-failure";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BodySchema = z.object({
  /** The Page's slug or immutable id. */
  slug: z.string().min(1),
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
    const result = await revalidatePageOp(target, body.slug, {
      // The web app acts for the person using it (ADR-0059), the only
      // authority a Missing-evidence confirmation may come from.
      authority: "human",
      ...(confirmation ? { confirmation } : {}),
    });
    return outcomeResponse(result, revalidationOutcome(result));
  });
}
