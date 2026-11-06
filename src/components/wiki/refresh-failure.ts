import { CONFIRM_FROM_THE_PAGE } from "@/lib/wiki/placement/checkout-refusal";
import type { RefreshTransportError } from "@/lib/wiki/refresh/page-refresh-client";
import {
  refreshFailureMessage as refreshWords,
  revalidationFailureMessage as revalidationWords,
  type RefreshFailure as RefreshResultFailure,
  type RevalidationFailure as RevalidationResultFailure,
} from "@/lib/wiki/refresh/refresh-failure";

/**
 * The reader's wording of refresh and Revalidation failures: the
 * surface-neutral words (`@/lib/wiki/refresh/refresh-failure`) plus what only the
 * reader says, where its human confirms missing evidence (the Page's
 * freshness dialog), and the transport failure only its fetch client meets.
 */

/** A Page refresh result that wrote nothing, or the request that never got one. */
type RefreshFailure = RefreshResultFailure | RefreshTransportError;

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
