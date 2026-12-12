import { z } from "zod";
import { ConfirmationField } from "@/app/api/confirmation";
import { handle, HttpError, outcomeResponse, parseBody } from "@/app/api/http-errors";
import { PROJECT_CHECKOUT_HEADER } from "@/lib/http/project-header";
import { CONFIRM_FROM_THE_PAGE } from "@/lib/wiki/placement/checkout-refusal";
import { PageSlugSchema, requireProjectTarget } from "@/app/api/preamble";
import { revalidatePageOp } from "@/lib/wiki/operations/operations";
import { revalidationOutcome } from "@/lib/wiki/refresh/refresh-failure";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BodySchema = z.object({
  slug: PageSlugSchema,
  review: z.object({
    id: z.string().nullable(),
    page: z.string().regex(/^[a-f0-9]{64}$/),
    source: z.string().regex(/^[a-f0-9]{64}$/),
    detail: z.object({
      lines: z.array(z.string().regex(/^[a-f0-9]{16}$/)).max(256),
      files: z.array(z.object({ path: z.string(), hash: z.string().regex(/^[a-f0-9]{64}$/) })).max(32),
      fileCount: z.number().int().nonnegative(),
    }).optional(),
  }).optional(),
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
    if (!body.review || !req.headers.get(PROJECT_CHECKOUT_HEADER)) {
      throw new HttpError(409, "Reload the Page and review its source before confirming.");
    }
    const target = await requireProjectTarget(req);
    const result = await revalidatePageOp(target, body.slug, {
      // The web app acts for the person using it, the only
      // authority a Missing-evidence confirmation may come from.
      authority: "human",
      review: body.review,
      ...(confirmation ? { confirmation } : {}),
    });
    // The web app's human confirms missing evidence in the Page's freshness
    // dialog, the one surface that calls this route.
    return outcomeResponse(result, revalidationOutcome(result, CONFIRM_FROM_THE_PAGE));
  });
}
