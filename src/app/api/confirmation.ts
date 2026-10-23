/**
 * The request-boundary parse of a **Missing-evidence confirmation** (ADR-0059),
 * shared by every route that accepts one (single refresh, Revalidation,
 * regeneration through both generate routes, and a repair's apply), so none
 * can accept a shape the others refuse.
 *
 * The web app acts for the person using it, so a confirmation that passes
 * here reaches Publication under human authority; Monotone capture then
 * judges it against the clone. This parse only keeps malformed data out: a
 * value that is not a plausible stored sha, or a read time that is not one.
 * The shas are compared with the Page's stored values as strings and never
 * reach a git argv (ADR-0059: no stored sha reaches git unplaced).
 */

import { HttpError } from "@/app/api/http";
import type { MissingEvidenceConfirmation } from "@/lib/wiki/publish/checkout-refusal";

/** More values than any Page holds evidence for; a bound, not a policy. */
const MAX_SHAS = 64;

/** A stored stamp as a Page may hold it: a short or full hex sha. */
const SHA = /^[0-9a-f]{4,64}$/;

/**
 * The confirmation in a request body, or undefined when the body carries
 * none. Anything else is a 400: `shas` must be 1 to 64 distinct hex strings
 * of 4 to 64 characters (lowercased here, so a value and its uppercase
 * spelling count once), and `readAt` a finite whole number of epoch ms at or
 * above 0, exactly as a refusal reported it.
 */
export function parseConfirmation(raw: unknown): MissingEvidenceConfirmation | undefined {
  if (raw === undefined) return undefined;
  const invalid = (why: string) =>
    new HttpError(400, `Invalid Missing-evidence confirmation: ${why}.`);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw invalid("expected an object with shas and readAt");
  }
  const { shas, readAt } = raw as Record<string, unknown>;
  if (!Array.isArray(shas) || shas.length === 0 || shas.length > MAX_SHAS) {
    throw invalid(`shas must list 1 to ${MAX_SHAS} values`);
  }
  const normalized: string[] = [];
  for (const sha of shas) {
    const value = typeof sha === "string" ? sha.trim().toLowerCase() : null;
    if (value === null || !SHA.test(value)) {
      throw invalid("each sha must be 4 to 64 hex characters");
    }
    if (normalized.includes(value)) throw invalid(`sha ${value} is listed twice`);
    normalized.push(value);
  }
  if (typeof readAt !== "number" || !Number.isSafeInteger(readAt) || readAt < 0) {
    throw invalid("readAt must be a whole number of epoch milliseconds at or above 0");
  }
  return { shas: normalized, readAt };
}
