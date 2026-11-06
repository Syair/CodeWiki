/**
 * Who a wiki write acts for, and what each kind of caller may do.
 *
 * Every writer names its caller's authority (ADR-0059, "Unattended runs and
 * the CLI"):
 *
 * - `human`: a person acting through the app, or the CLI on an interactive
 *   TTY. The only authority that may confirm missing evidence.
 * - `direct`: the Agent that changed the code, writing through the Live
 *   endpoint it spawned (ADR-0027, ADR-0039).
 * - `unattended`: an Unattended run, meaning a CLI, CI or Live endpoint
 *   invocation with neither human nor direct authority. It may create Pages
 *   and select the Pages the verdict recommends refreshing, but it never
 *   takes a decision that needs a person or the code's author, and until
 *   located refresh ships it may not run the refresh itself
 *   ({@link mayRefresh}).
 *
 * Authority fails closed. Each predicate below allows a privilege only for the
 * authorities it names, never for "anything but unattended", so a value this
 * module does not recognize (an untyped caller, a stale string) is treated as
 * the least-trusted caller. Client-safe: no imports, no IO.
 */

export type CallerAuthority = "human" | "direct" | "unattended";

/** The authorities that may take a decision an Unattended run may not. */
export type AttendedAuthority = Exclude<CallerAuthority, "unattended">;

/** The authorities an Agent caller may hold: never a human's (ADR-0059). */
export type AgentAuthority = Exclude<CallerAuthority, "human">;

function isAttended(authority: CallerAuthority): authority is AttendedAuthority {
  return authority === "human" || authority === "direct";
}

/**
 * Persist auto-detected policy: the trunk (ADR-0047:31) or `code.root`.
 * ADR-0059: an Unattended run never persists auto-detected policy, and
 * `code.root` is written by the first interactive stamping write (:27).
 */
export function mayPersistPolicy(authority: CallerAuthority): boolean {
  return isAttended(authority);
}

/**
 * Confirm that absent evidence was never on the trunk (a Missing-evidence
 * confirmation). ADR-0059: human-only authority data; neither the direct
 * change-author nor an Unattended run may vouch for it.
 */
export function mayConfirmMissingEvidence(authority: CallerAuthority): boolean {
  return authority === "human";
}

/**
 * Rewrite an existing Page's content in place: a Direct-authoring update, a
 * regeneration in place, or a fold into an existing Area. ADR-0059: an
 * Unattended run may create Pages but never fold-update an existing one.
 */
export function mayFoldUpdateExisting(authority: CallerAuthority): boolean {
  return isAttended(authority);
}

/**
 * Revalidate: attest that unchanged prose still describes changed code
 * (ADR-0039). ADR-0059: an Unattended run never Revalidates, which is why the
 * unattended Live endpoint drops `revalidate_page`.
 */
export function mayRevalidate(authority: CallerAuthority): authority is AttendedAuthority {
  return isAttended(authority);
}

/**
 * Refresh a Page: run the Agent on it and recapture its evidence. A refresh
 * today recaptures the evidence of every Reference on the Page, not only of
 * those the Agent was shown changing, so an Unattended run would re-attest
 * References no one reviewed (ADR-0059:100). Located refresh (design P10)
 * removes that; until it ships, only an attended caller refreshes, and an
 * Unattended sweep may select but not refresh.
 */
export function mayRefresh(authority: CallerAuthority): authority is AttendedAuthority {
  return isAttended(authority);
}

/** Why a refresh was refused for its caller, in the one wording every surface prints. */
export const REFRESH_FORBIDDEN =
  "An Unattended run cannot refresh Pages yet: a refresh recaptures the evidence of every " +
  "Reference on a Page, including those the Agent did not change, and only a person may " +
  "vouch for that. Nothing was written.";

/**
 * Run repair-anchor, in the in-repo shape and in a wiki repository alike.
 * ADR-0059: choosing among a repair's ranked proposals is a human's call, so
 * an Unattended run never repairs an anchor in either shape.
 */
export function mayRepairAnchor(authority: CallerAuthority): boolean {
  return isAttended(authority);
}

/**
 * Whether every cited path must be clean against HEAD. ADR-0059: an
 * Unattended run's cited paths must be clean. The one predicate that binds
 * rather than permits, so failing closed means an unrecognized authority is
 * held to the rule too.
 */
export function requiresCleanCitedPaths(authority: CallerAuthority): boolean {
  return !isAttended(authority);
}

/**
 * Why a Revalidation was refused for its caller (ADR-0059): an Unattended run
 * never attests a Page, and only a human confirms missing evidence. The
 * `forbidden` result carries no message of its own, so this is its one
 * wording, which the reader's dialog and the Live endpoint's
 * `revalidate_page` both print. It lives here, beside the rule it words,
 * because this module is the one both sides may import.
 */
export const REVALIDATION_FORBIDDEN =
  "This caller may not Revalidate this Page: an Unattended run never attests a Page, and " +
  "only a human may confirm missing evidence (ADR-0059). Nothing was written.";
