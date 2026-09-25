/**
 * **Evidence placement**'s client-safe half (ADR-0059): the class each stored
 * commit value is placed in, and the per-Page summary the Freshness verdict,
 * the drift banner and the dashboard read. Types and pure functions only, so a
 * Client Component can import it; the server half that asks git lives in
 * `evidence-placement.ts`.
 *
 * Only a value positively placed newer than the checkout suppresses a
 * comparison (ADR-0059, "Considered and rejected"). Every other class, a
 * placement failure included, leaves Drift comparing as it does today.
 */

/** The two first-parent lines a value can be found on. */
export type LineName = "tracking" | "local";

/**
 * Where one stored commit value sits in this clone, relative to a commit X
 * (HEAD for a read, the stamp S for a write).
 */
export type Placement =
  /** On a trunk first-parent line and contained in X. */
  | { class: "line"; full: string; line: LineName }
  /** On a trunk first-parent line and not contained in X: **Checkout behind**. */
  | { class: "newer"; full: string; line: LineName }
  /**
   * Reachable from a local ref or a reflog, on neither line. With no Trunk
   * basis every reachable value lands here, so it is still compared.
   */
  | { class: "off-line"; full: string }
  /**
   * Not reachable. `in-repo` is proven off-trunk: an in-repo clone holding the
   * Page holds every trunk stamp on it. In a wiki repository it may simply be
   * newer than the last fetch.
   */
  | { class: "absent"; proof: "in-repo" | "wiki-repository" }
  /** Absent, or its containment undecidable, because the clone is shallow. */
  | { class: "shallow" }
  | {
      class: "unknown";
      cause: "malformed" | "ambiguous" | "no-head" | "git-timed-out" | "git-failed";
    };

/**
 * What a reader must do in the code repository before this checkout can judge
 * the Page (ADR-0059, "The verdict never recommends what the checkout cannot
 * do"). P5.2 adds `fetch-then-confirm` for an absent value in a wiki
 * repository; until then that value reads as today's off-line one.
 *
 * A runtime list, so an MCP output schema enumerates exactly these: the SDK
 * rejects a result whose enum value the schema lacks, so a remedy added here
 * reaches every schema built from the list in the same change.
 */
export const CHECKOUT_REMEDIES = ["pull", "fetch-full-history"] as const;

export type CheckoutRemedy = (typeof CHECKOUT_REMEDIES)[number];

/** One Page's evidence values, summarized for the verdict. */
export type PagePlacementSummary = {
  /** The trunk the remedy names; null without a Trunk basis. */
  trunk: string | null;
  /** Evidence values placed newer than the checkout, as the Page stores them. */
  newer: string[];
  /** Evidence values a shallow clone could not place, as the Page stores them. */
  shallow: string[];
  /**
   * Some value could not be placed at all (malformed, ambiguous, or git did
   * not answer), or placement did not run. Never a remedy: an unplaced value
   * is compared, as it always was.
   */
  incomplete: boolean;
};

/**
 * The summary for a Page placement did not run for: incomplete, with no
 * remedy, so the verdict falls back to today's reading.
 */
export const UNPLACED: PagePlacementSummary = Object.freeze({
  trunk: null,
  newer: Object.freeze([]) as unknown as string[],
  shallow: Object.freeze([]) as unknown as string[],
  incomplete: true,
});

/**
 * The full sha git printed for a value placed in this clone, which is the
 * only form a stored value may take onto a git argv (ADR-0059: no stored sha
 * reaches git unplaced). Null for every class that is not in the clone, and
 * never the stored value itself: an abbreviation would be resolved by git
 * against every object in the store, reachable or not.
 */
export function placedSha(placement: Placement): string | null {
  switch (placement.class) {
    case "line":
    case "newer":
    case "off-line":
      return placement.full;
    default:
      return null;
  }
}

/**
 * Summarize one Page's evidence values (its Page anchor and every Location
 * commit) from a placement of them. A value the map lacks counts as unplaced.
 * Repeated values are summarized once, in first-seen order.
 */
export function summarizePagePlacement(
  values: readonly string[],
  placed: ReadonlyMap<string, Placement>,
  trunk: string | null,
): PagePlacementSummary {
  const newer: string[] = [];
  const shallow: string[] = [];
  let incomplete = false;
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    const placement = placed.get(value);
    if (!placement) {
      incomplete = true;
      continue;
    }
    if (placement.class === "newer") newer.push(value);
    else if (placement.class === "shallow") shallow.push(value);
    else if (placement.class === "unknown") incomplete = true;
  }
  return { trunk, newer, shallow, incomplete };
}

/**
 * The Checkout remedy a Page's evidence values call for: pull when one is
 * newer than the checkout, else fetch full history when a shallow clone could
 * not place one, else none. Pull wins because it is the cheaper act and may
 * clear both: the pulled commits often bring the missing history with them.
 */
export function checkoutRemedy(summary: PagePlacementSummary): CheckoutRemedy | null {
  if (summary.newer.length > 0) return "pull";
  if (summary.shallow.length > 0) return "fetch-full-history";
  return null;
}

/**
 * A Checkout remedy together with its one wording, as a surface receives it:
 * get_page's `remedy`, and the reader's banner and dialog.
 */
export type CheckoutRemedyNotice = { kind: CheckoutRemedy; instruction: string };

/** The {@link CheckoutRemedyNotice} for a remedy, worded by {@link remedyInstruction}. */
export function remedyNotice(remedy: CheckoutRemedy, trunk: string | null): CheckoutRemedyNotice {
  return { kind: remedy, instruction: remedyInstruction(remedy, trunk) };
}

/**
 * What a **Checkout behind** citation means to an Agent, in the one wording
 * every tool description that mentions one uses (get_page's `checkoutBehind`,
 * Ask's get_page, capability_search's `checkoutBehind`), so no two can
 * disagree about whether it is evidence. It completes "…was". It names no
 * remedy: only {@link remedyInstruction} words those, and a description
 * points at `remedy.instruction` instead of paraphrasing it.
 */
export const CHECKOUT_BEHIND_MEANING =
  "not compared, because its evidence is newer than this checkout: that is not evidence of " +
  "change, and this checkout's older source cannot verify it";

/**
 * The one wording of each remedy, which every surface prints as is (the
 * verdict's reason, the reader dialog, get_page), so no two can disagree.
 */
export function remedyInstruction(remedy: CheckoutRemedy, trunk: string | null): string {
  switch (remedy) {
    case "pull":
      return `Pull ${trunk ?? "the trunk"} in the code repository before any write on this Page.`;
    case "fetch-full-history":
      return (
        "Fetch full history (git fetch --unshallow) in the code repository before any " +
        "write on this Page."
      );
  }
}
