/**
 * The request-boundary parse of a **Missing-evidence confirmation** (ADR-0059),
 * shared by every route that accepts one (single refresh, Revalidation,
 * regeneration through both generate routes, and a repair's apply). Its rules
 * are `MissingEvidenceConfirmationSchema`'s, the same `codewiki revalidate`
 * reads its flags by, so no surface can accept a shape another refuses.
 *
 * The web app acts for the person using it, so a confirmation that passes
 * here reaches Publication under human authority; Monotone capture then
 * judges it against the clone.
 */

import { z } from "zod";
import { HttpError } from "@/app/api/http-errors";
import type { MissingEvidenceConfirmation } from "@/lib/wiki/placement/checkout-refusal";
import { readMissingEvidenceConfirmation } from "@/lib/wiki/placement/checkout-refusal";

/** The confirmation in a request body, or undefined when the body carries none; anything else is a 400. */
export function parseConfirmation(raw: unknown): MissingEvidenceConfirmation | undefined {
  if (raw === undefined) return undefined;
  const read = readMissingEvidenceConfirmation(raw);
  if (!read.ok) throw new HttpError(400, `Invalid Missing-evidence confirmation: ${read.why}.`);
  return read.confirmation;
}

/**
 * A request body's `confirmation` field, for a route's schema: optional, and
 * read by {@link parseConfirmation} as the body is parsed, so the route gets
 * the confirmation already checked. A malformed one is still the 400 naming
 * why, thrown from the parse rather than folded into the generic issue list.
 */
export const ConfirmationField = z.unknown().optional().transform(parseConfirmation);
