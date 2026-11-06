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
  withCheckoutRefusal,
  type MissingEvidenceConfirmation,
  type RefusableResult,
} from "@/lib/wiki/placement/checkout-refusal";
import type { RepairApplied } from "./repair-apply";

export function proposeRepairs(slug: string): Promise<ActionResult<PageRepairs>> {
  return getJson<PageRepairs>(`/api/repair/propose?slug=${encodeURIComponent(slug)}`);
}

/**
 * Accept one repair candidate; `confirmation` answers an `evidence-missing`
 * refusal. In a Wiki repository an applied repair names the Location commit
 * it stamped (ADR-0059:94). Anything that wrote nothing is a failure in the
 * one message the server worded, with a Checkout refusal read off it as
 * `refusal` for the confirm step to re-send.
 */
export async function applyRepair(input: {
  slug: string;
  refIndex: number;
  original: Reference;
  replacement: Reference;
  confirmation?: MissingEvidenceConfirmation;
}): Promise<RefusableResult<RepairApplied>> {
  return withCheckoutRefusal(await postJson<RepairApplied>("/api/repair/apply", input));
}

/** Re-point a dangling CrossLink on one Page to `to`, or remove it (`null`). */
export function repairCrossLink(input: {
  slug: string;
  from: string;
  to: string | null;
}): Promise<ActionResult<unknown>> {
  return postJson<unknown>("/api/repair/crosslink", input);
}
