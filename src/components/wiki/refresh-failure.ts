import { CONFIRM_FROM_THE_PAGE, type CheckoutRemedyRefusal } from "@/lib/wiki/checkout-refusal";
import type { RefreshTransportError } from "@/lib/wiki/page-refresh-client";
import {
  checkoutRefusalMessage as refusalWords,
  refreshFailureMessage as refreshWords,
  revalidationFailureMessage as revalidationWords,
  type RefreshFailure as RefreshResultFailure,
  type RevalidationFailure as RevalidationResultFailure,
} from "@/lib/wiki/refresh-failure";

/**
 * The reader's wording of refresh and Revalidation failures: the
 * surface-neutral words (`@/lib/wiki/refresh-failure`) plus what only the
 * reader says, where its human confirms missing evidence (the Page's
 * freshness dialog), and the transport failure only its fetch client meets.
 */

/** A Page refresh result that wrote nothing, or the request that never got one. */
export type RefreshFailure = RefreshResultFailure | RefreshTransportError;

// Worded once, beside the refusal it answers, so the structural passes'
// variant cannot drift from it.
export { CONFIRM_FROM_THE_PAGE };

/**
 * A Checkout refusal (ADR-0059) as the reader prints it. A surface that can
 * confirm (the reader's dialog) shows its confirm step instead of this text.
 */
export function checkoutRefusalMessage(refusal: CheckoutRemedyRefusal): string {
  return refusalWords(refusal, CONFIRM_FROM_THE_PAGE);
}

/** Why a refresh wrote nothing, as the drift dashboard's row and the refresh dialog show it. */
export function refreshFailureMessage(outcome: RefreshFailure): string {
  return outcome.status === "transport-error"
    ? outcome.message
    : refreshWords(outcome, CONFIRM_FROM_THE_PAGE);
}

/** A Revalidation result that wrote nothing, or the request that never got one. */
export type RevalidationFailure = RevalidationResultFailure | RefreshTransportError;

/** Why a Revalidation wrote nothing, in the reader dialog's words. */
export function revalidationFailureMessage(outcome: RevalidationFailure): string {
  return outcome.status === "transport-error"
    ? outcome.message
    : revalidationWords(outcome, CONFIRM_FROM_THE_PAGE);
}
