import type { RefreshPageResult, RevalidatePageResult } from "@/lib/wiki/page-refresh";
import type { RefreshTransportError } from "@/lib/wiki/page-refresh-client";

/** A Page refresh result that wrote nothing and asks nothing of the user. */
export type RefreshFailure =
  | Exclude<RefreshPageResult, { status: "updated" | "revalidation-required" }>
  | RefreshTransportError;

/**
 * Why a refresh wrote nothing, in the words both refresh surfaces show: the
 * drift dashboard's row and the reader's refresh dialog.
 *
 * Exhaustive over the statuses, so a new refusal fails the build here instead
 * of falling through to another status's words. Each surface once carried its
 * own chain of conditionals ending in "was not found", and a status neither
 * chain named read as a missing Page.
 */
export function refreshFailureMessage(outcome: RefreshFailure): string {
  switch (outcome.status) {
    case "transport-error":
    case "conflict":
    case "needs-clean-source":
    case "needs-checkout-remedy":
      return outcome.message;
    case "needs-full-repair":
    case "invalid":
      return outcome.errors.join("; ");
    case "busy":
      return "Another wiki write is in progress. Try again shortly.";
    case "cancelled":
      return "Cancelled";
    case "not-found":
      return `Page "${outcome.slug}" was not found.`;
    default: {
      const unhandled: never = outcome;
      return String(unhandled);
    }
  }
}

/** A Revalidation result that wrote nothing. */
export type RevalidationFailure =
  | Exclude<RevalidatePageResult, { status: "revalidated" }>
  | RefreshTransportError;

/**
 * Why a Revalidation wrote nothing, in the reader dialog's words. Exhaustive
 * for the same reason as {@link refreshFailureMessage}: the chain it replaced
 * ended in "was not found", so any status it did not name, a new refusal
 * included, told the reader their Page was missing.
 */
export function revalidationFailureMessage(outcome: RevalidationFailure): string {
  switch (outcome.status) {
    case "transport-error":
    case "conflict":
    case "needs-checkout-remedy":
      return outcome.message;
    case "invalid":
      return outcome.errors.join("; ");
    case "busy":
      return "Another wiki write is in progress. Try again shortly.";
    case "forbidden":
      return "This caller is not authorized to Revalidate.";
    case "not-found":
      return `Page "${outcome.slug}" was not found.`;
    default: {
      // Unreachable by type; a status only a newer server sends still reads
      // as what it is rather than as a missing Page.
      const unhandled: never = outcome;
      return `Revalidation did not complete (${String((unhandled as { status?: unknown }).status)}).`;
    }
  }
}
