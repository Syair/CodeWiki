import { parseConfirmation } from "@/app/api/confirmation";
import { handle, HttpError, outcomeResponse, parseJson } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import { revalidatePageOp } from "@/lib/wiki/operations/operations";
import { revalidationOutcome } from "@/lib/wiki/refresh/refresh-failure";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  /** The Page's slug or immutable id. */
  slug: string;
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
    if (typeof body.slug !== "string" || !body.slug) {
      throw new HttpError(400, "A Page slug or id is required");
    }
    const confirmation = parseConfirmation(body.confirmation);
    const target = await requireProjectTarget({ cwd: body.cwd });
    const result = await revalidatePageOp(target, body.slug, {
      // The web app acts for the person using it (ADR-0059), the only
      // authority a Missing-evidence confirmation may come from.
      authority: "human",
      ...(confirmation ? { confirmation } : {}),
    });
    return outcomeResponse(result, revalidationOutcome(result));
  });
}
