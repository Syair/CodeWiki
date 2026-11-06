/**
 * Browser transport for repairs at the point of change (ADR-0028): proposing
 * and accepting a Reference repair (`/api/repair/propose`, `/api/repair/apply`)
 * and re-pointing or removing a dangling CrossLink (`/api/repair/crosslink`).
 */

import type { PageRepairs } from "@/lib/drift/repair";
import type { Reference } from "@/lib/wiki/page/schema";
import {
  getJson,
  postJson,
  type ActionResult,
} from "@/lib/http/action-result";
import {
  confirmationFor,
  readCheckoutRefusal,
  type CheckoutRemedyRefusal,
  type MissingEvidenceConfirmation,
} from "@/lib/wiki/placement/checkout-refusal";

export function proposeRepairs(slug: string): Promise<ActionResult<PageRepairs>> {
  return getJson<PageRepairs>(`/api/repair/propose?slug=${encodeURIComponent(slug)}`);
}

/**
 * What one accepted repair came back as, read from `/api/repair/apply`.
 *
 * - `applied`: the anchor was re-pointed. In a Wiki repository the repaired
 *   Reference was also stamped with a Location commit (ADR-0059:94), which
 *   `locatedAt` names; null in the in-repo shape, which stamps none.
 * - `confirm`: an `evidence-missing` refusal (409), which a human answers
 *   with a Missing-evidence confirmation.
 * - `refused`: anything else that wrote nothing, in the one message the
 *   server worded: a Checkout refusal that asks the checkout to move (409,
 *   pull or fetch full history), a Location commit that could not be stamped
 *   (409: off-trunk, configuration, or a retry), a forbidden authority
 *   (403), a plain failure, or a request that never reached the server.
 */
type RepairApplyOutcome =
  | { kind: "applied"; locatedAt: string | null }
  | { kind: "confirm"; refusal: CheckoutRemedyRefusal }
  | { kind: "refused"; message: string };

/**
 * Read a repair's answer, structured failure bodies included. The route
 * answers every refusal with `error`, the one message every surface prints,
 * and puts a Checkout refusal's fields beside it (ADR-0059), so the confirm
 * step can re-send the values and read time without parsing words. A body
 * that holds no refusal of a known shape is read by its `error` alone, so
 * nothing reads as a success and nothing is left unworded.
 */
export function readRepairApply(result: ActionResult<unknown>): RepairApplyOutcome {
  if (result.ok) {
    const body = result.data;
    const locatedAt =
      typeof body === "object" && body !== null && "locatedAt" in body
        ? (body as { locatedAt: unknown }).locatedAt
        : null;
    return { kind: "applied", locatedAt: typeof locatedAt === "string" ? locatedAt : null };
  }
  const body = result.body;
  if (typeof body === "object" && body !== null) {
    const { kind, message } = body as { kind?: unknown; message?: unknown };
    if (kind === "needs-checkout-remedy") {
      const refusal = readCheckoutRefusal(body);
      if (refusal && confirmationFor(refusal)) return { kind: "confirm", refusal };
      if (refusal) return { kind: "refused", message: refusal.message };
    }
    if ((kind === "refused" || kind === "forbidden") && typeof message === "string" && message) {
      return { kind: "refused", message };
    }
  }
  return { kind: "refused", message: result.error };
}

/** Accept one repair candidate; `confirmation` answers an `evidence-missing` refusal. */
export async function applyRepair(input: {
  slug: string;
  refIndex: number;
  original: Reference;
  replacement: Reference;
  confirmation?: MissingEvidenceConfirmation;
}): Promise<RepairApplyOutcome> {
  return readRepairApply(await postJson<unknown>("/api/repair/apply", input));
}

/** Re-point a dangling CrossLink on one Page to `to`, or remove it (`null`). */
export function repairCrossLink(input: {
  slug: string;
  from: string;
  to: string | null;
}): Promise<ActionResult<unknown>> {
  return postJson<unknown>("/api/repair/crosslink", input);
}
