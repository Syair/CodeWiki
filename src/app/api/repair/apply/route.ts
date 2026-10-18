/**
 * Apply one accepted repair: re-point a single reference's anchor in a page's
 * frontmatter. The original reference travels with the request so a stale
 * proposal (page regenerated since it was made) is rejected instead of
 * clobbering the wrong entry.
 *
 * In a wiki repository the repair also stamps a Location commit, so it can be
 * refused for the checkout's sake (ADR-0059:94). Those refusals answer 409
 * with their structured fields beside `error`, the one message every surface
 * prints, so a client can offer the remedy without parsing words; a forbidden
 * authority answers 403.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { parseConfirmation } from "@/app/api/confirmation";
import { ReferenceSchema } from "@/lib/wiki/page/schema";
import { resolveAppWikiTarget } from "@/lib/wiki/runtime/target";
import { applyRepair } from "@/lib/wiki/freshness/repair-apply";
import type { MissingEvidenceConfirmation } from "@/lib/wiki/publish/checkout-refusal";
import { HttpError, internalError, jsonError } from "@/app/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BodySchema = z.object({
  slug: z.string().min(1),
  refIndex: z.number().int().nonnegative(),
  original: ReferenceSchema,
  replacement: ReferenceSchema,
  /**
   * A human's Missing-evidence confirmation (ADR-0059), re-sent exactly as an
   * `evidence-missing` refusal gave its values and `readAt`. Parsed by the
   * shared boundary every confirming route uses.
   */
  confirmation: z.unknown().optional(),
});

export async function POST(req: Request) {
  let body: z.infer<typeof BodySchema>;
  try {
    body = BodySchema.parse(await req.json());
  } catch {
    return jsonError("Invalid request body", 400);
  }
  let confirmation: MissingEvidenceConfirmation | undefined;
  try {
    confirmation = parseConfirmation(body.confirmation);
  } catch (err) {
    if (err instanceof HttpError) return jsonError(err.message, err.status);
    throw err;
  }

  const target = await resolveAppWikiTarget();
  let result: Awaited<ReturnType<typeof applyRepair>>;
  try {
    result = await applyRepair(
      body.slug,
      body.refIndex,
      body.original,
      body.replacement,
      target,
      {
        // The web app acts for the person using it (ADR-0059): choosing
        // among ranked proposals is theirs, and so is a Missing-evidence
        // confirmation.
        authority: "human",
        ...(confirmation ? { confirmation } : {}),
      },
    );
  } catch (err) {
    // Disk full, permissions, .codewiki/ vanished mid-write. The reason is an
    // absolute path away from the client; it goes to the terminal instead.
    return internalError(`api/repair/apply "${body.slug}"`, err);
  }

  switch (result.kind) {
    case "ok":
      return NextResponse.json(
        result.locatedAt === undefined ? { ok: true } : { ok: true, locatedAt: result.locatedAt },
      );
    case "not-found":
      return jsonError(result.message, 404);
    case "mismatch":
      return jsonError(result.message, 409);
    case "busy":
      return jsonError(result.message, 409);
    case "invalid":
      return jsonError(result.message, 400);
    case "needs-checkout-remedy":
    case "refused":
      return NextResponse.json({ error: result.message, ...result }, { status: 409 });
    case "forbidden":
      return NextResponse.json({ error: result.message, ...result }, { status: 403 });
    default: {
      // A kind added to ApplyRepairResult without a status here fails the
      // typecheck; one that arrives anyway is refused, never read as success.
      const unhandled: never = result;
      return internalError(
        `api/repair/apply "${body.slug}"`,
        new Error(`unhandled repair result ${JSON.stringify(unhandled)}`),
      );
    }
  }
}
