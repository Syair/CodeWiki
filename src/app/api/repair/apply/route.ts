/**
 * Apply one accepted repair: re-point a single reference's anchor in a page's
 * frontmatter. The original reference travels with the request so a stale
 * proposal (page regenerated since it was made) is rejected instead of
 * clobbering the wrong entry.
 *
 * In a wiki repository the repair also stamps a Location commit, so it can be
 * refused for the checkout's sake. Those refusals answer 409
 * with the refusal under `refusal` beside `error`, the one message every
 * surface prints, so a client can offer the remedy without parsing words; a forbidden
 * authority answers 403.
 */

import { z } from "zod";
import { ConfirmationField } from "@/app/api/confirmation";
import { ReferenceSchema } from "@/lib/wiki/page/schema";
import { applyRepair, repairApplyOutcome, type RepairApplied } from "@/lib/wiki/refresh/repair-apply";
import { handle, outcomeResponse, parseBody } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BodySchema = z.object({
  slug: z.string().min(1),
  refIndex: z.number().int().nonnegative(),
  original: ReferenceSchema,
  replacement: ReferenceSchema,
  /**
   * A human's Missing-evidence confirmation, re-sent exactly as an
   * `evidence-missing` refusal gave its values and `readAt`. Parsed by the
   * shared boundary every confirming route uses.
   */
  confirmation: ConfirmationField,
});

export async function POST(req: Request) {
  return handle(async () => {
    const body = await parseBody(req, BodySchema);
    const { confirmation } = body;
    const target = await requireProjectTarget(req);
    const result = await applyRepair(
      body.slug,
      body.refIndex,
      body.original,
      body.replacement,
      target,
      {
        // The web app acts for the person using it: choosing
        // among ranked proposals is theirs, and so is a Missing-evidence
        // confirmation.
        authority: "human",
        ...(confirmation ? { confirmation } : {}),
      },
    );
    return outcomeResponse(
      result,
      repairApplyOutcome(result),
      (result.kind === "ok" && result.locatedAt !== undefined
        ? { ok: true, locatedAt: result.locatedAt }
        : { ok: true }) satisfies RepairApplied,
    );
  }, "api/repair/apply");
}
