/**
 * Reducing a real workflow result to the shape a scorer judges (COD-205).
 *
 * Pure: the caller performs the IO — running the Agent, reading the Page that
 * landed — and passes what it read. Keeping the reduction here is what lets the
 * interesting decisions (which refresh statuses count as "flagged", which
 * Reference kinds gold can match) be stated once and tested, rather than
 * buried in the runner as inline predicates nobody revisits.
 *
 * One asymmetry is deliberate. `qaOutputOf` returns null on a failed Ask,
 * because there is no answer to look at and the reducer cannot tell a network
 * failure from a malformed one — that call belongs to the runner, which holds
 * the terminal reason. `flowOutputOf` always returns an output, because a
 * generation that failed validation *is* the measurement: the Page did not
 * make it, and that is a legitimate zero rather than a missing sample.
 */

import type { AskResult } from "@/lib/wiki/ask/ask";
import type { GenerateExecutionResult } from "@/lib/wiki/generation/generate-page";
import type { RefreshPageResult } from "@/lib/wiki/refresh/page-refresh";
import type { Reference } from "@/lib/wiki/page/schema";

import type { DiffOutput, FlowOutput, GoldSymbolRef, QaOutput } from "./types";

/**
 * Refresh statuses that mean "this Page was affected".
 *
 * All three are refresh reporting that the Page no longer matches its sources:
 * it rewrote the Page, it wants the References re-verified, or it gave up and
 * asked for a full regeneration. The remaining statuses (`not-found`,
 * `invalid`, `busy`, `cancelled`, `conflict`, `needs-clean-source`, and
 * `needs-checkout-remedy`, whether refused for a Checkout-behind Page or by
 * Monotone capture against the Run anchor, before any Agent call or at
 * publication) are failures to *decide*, and counting them as flags would
 * score a broken run as a cautious one: a checkout behind the Page says
 * nothing about whether the code under test affected it.
 */
const FLAGGED_REFRESH_STATUSES = new Set<RefreshPageResult["status"]>([
  "updated",
  "revalidation-required",
  "needs-full-repair",
]);

/**
 * Symbol References only.
 *
 * A Page also cites whole files and line ranges, but gold names symbols, and
 * comparing a `file` Reference against a `(path, symbol)` key would silently
 * count as an extra on every case.
 */
export function symbolRefsOf(references: readonly Reference[]): GoldSymbolRef[] {
  return references.flatMap((ref) =>
    ref.kind === "symbol" ? [{ path: ref.path, symbol: ref.symbol }] : [],
  );
}

/** Only one validation retry exists (ADR-0007), so anything above 1 reads as 2. */
function validationAttempt(attempts: number): 1 | 2 {
  return attempts > 1 ? 2 : 1;
}

/**
 * Reduce one Ask exchange.
 *
 * Returns null when Ask reported failure: there is no answer, and whether that
 * should count as a scored zero or an unscored trial depends on the terminal
 * reason, which the runner holds and this does not.
 *
 * Ask already resolves each citation to a validated `AskPageRef` carrying the
 * immutable Page id, which is what gold is annotated with — so a Page renamed
 * between annotation and run still matches, with no slug lookup in between.
 */
export function qaOutputOf(result: AskResult): QaOutput | null {
  if (result.status === "failed") return null;

  return {
    pages: result.pages.map((page) => page.id),
    quotesVerified: result.quotes.filter((q) => q.verified).length,
    quotesTotal: result.quotes.length,
    degraded: result.degraded,
  };
}

/**
 * Reduce one Page generation.
 *
 * `references` is the frontmatter of the Page that landed — empty when nothing
 * did. `allReferencesResolvable` currently mirrors validation, because
 * generation canonicalizes and resolves every Reference before it publishes,
 * so an unresolvable one never reaches disk. It stays a separate field because
 * an independent re-resolution against the anchored sources is the honest
 * check, and that is worth adding once the runner can afford it.
 *
 * Generation has no "flagged" reading to miscount, and a flow case only
 * creates Pages: phase `checkout`, Monotone capture refusing a regeneration's
 * stamp against the Page on disk (ADR-0059), cannot reach this reduction.
 */
export function flowOutputOf(
  result: GenerateExecutionResult,
  references: readonly Reference[],
): FlowOutput {
  const published = result.ok;

  return {
    references: symbolRefsOf(references),
    validationPassed: published,
    validationAttempt: validationAttempt(result.attempts),
    allReferencesResolvable: published,
  };
}

/**
 * Reduce one diff refresh across many Pages.
 *
 * `referencesAfter` is the union of every refreshed Page's References — the
 * gold's `mustContain`/`mustNotContain` are statements about the wiki after the
 * run, not about any single Page, because a Reference can legitimately move
 * between Pages as the code moves.
 */
export function diffOutputOf(
  pages: readonly { slug: string; result: RefreshPageResult }[],
  referencesAfter: readonly Reference[],
  slugToPageId: ReadonlyMap<string, string>,
): DiffOutput {
  const flaggedPages = pages.flatMap(({ slug, result }) => {
    if (!FLAGGED_REFRESH_STATUSES.has(result.status)) return [];
    const id = slugToPageId.get(slug);
    return id ? [id] : [];
  });

  return {
    flaggedPages,
    referencesAfter: symbolRefsOf(referencesAfter),
  };
}
