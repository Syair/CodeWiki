/**
 * **Evidence placement**'s client-safe half (ADR-0059): the class each stored
 * commit value is placed in, and the per-Page summary the Freshness verdict,
 * the drift banner and the dashboard read. Types and pure functions only, so a
 * Client Component can import it; the server half that asks git lives in
 * `evidence-placement.ts`. It also holds the two stamp rules every reader of
 * stored evidence shares, {@link freshnessAnchor} and {@link placedSha}, so the
 * drift engine reads them without depending on Lag.
 *
 * Only a value positively placed newer than the checkout suppresses a
 * comparison (ADR-0059, "Considered and rejected"). Every other class, a
 * placement failure included, leaves Drift comparing as it does today.
 */

/** The two first-parent lines a value can be found on. */
export type LineName = "tracking" | "local";

/**
 * How many hex digits a commit shows wherever CodeWiki prints one (a basis
 * label, HEAD, a Run anchor, an Impact range): enough to stay unambiguous in
 * a large repository, where git's own `--short` grows past 7, and the same on
 * every surface, the browser's included, so one commit is never named two ways.
 */
export const LABEL_SHA_LENGTH = 12;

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
   * Page holds every trunk stamp on it. In a `wiki-repository` it may simply
   * be newer than the last fetch, which a fetch and a human's Missing-evidence
   * confirmation settle. `undecided` is absence in a deployment shape CodeWiki
   * could not decide: it proves nothing either, yet no stamp and no
   * confirmation is taken there (ADR-0059), so it names no remedy and reads
   * off-line, as every absence did before fetch-then-confirm existed, while a
   * stamp refuses it.
   */
  | { class: "absent"; proof: "in-repo" | "wiki-repository" | "undecided" }
  /** Absent, or its containment undecidable, because the clone is shallow. */
  | { class: "shallow" }
  /**
   * Not placed. `wrong-repository` is every value of a clone that is not the
   * code repository a Wiki repository records (`code.root`, ADR-0059:27):
   * nothing it holds describes the Pages' code, so no class would be true,
   * and the one configuration error names the fix instead.
   */
  | {
      class: "unknown";
      cause:
        | "malformed"
        | "ambiguous"
        | "no-head"
        | "git-timed-out"
        | "git-failed"
        | "wrong-repository";
    };

/**
 * What a reader must do in the code repository before this checkout can judge
 * the Page (ADR-0059, "The verdict never recommends what the checkout cannot
 * do"): pull when a value is newer than the checkout, fetch full history when
 * a shallow clone cannot place one, and `fetch-then-confirm` when one is
 * absent from a wiki repository's code clone. That last one ends in a human
 * Missing-evidence confirmation, which ships with it: no remedy is named
 * before the path that resolves it.
 *
 * A runtime list, so an MCP output schema enumerates exactly these: the SDK
 * rejects a result whose enum value the schema lacks, so a remedy added here
 * reaches every schema built from the list in the same change.
 */
export const CHECKOUT_REMEDIES = ["pull", "fetch-full-history", "fetch-then-confirm"] as const;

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
   * Evidence values absent from a wiki repository's code clone, as the Page
   * stores them: they may simply be newer than its last fetch. An absent
   * value an in-repo clone proves off-trunk is not listed; it reads off-line.
   * Nor is one in a shape CodeWiki could not decide (`undecided`), whose
   * writes are all refused on the layout, so fetch-then-confirm could not
   * resolve it.
   */
  missing: string[];
  /**
   * Some value could not be placed at all (malformed, ambiguous, git did not
   * answer, or the clone is another repository), or placement did not run.
   * Never a remedy: an unplaced value is compared, as it always was.
   */
  incomplete: boolean;
  /**
   * The clone is shallow, so it cannot verify that it is the code repository
   * this Wiki repository records (`code.root`, ADR-0059:27). Clone-wide, so
   * every Page of a shallow Wiki repository clone carries it, and every stamp
   * there is refused until full history is fetched.
   */
  codeRootUnverifiable: boolean;
  /**
   * The clone failed the Wiki repository's `code.root` check: it is another
   * repository, or the recorded value is unusable (ADR-0059:27). Clone-wide
   * like {@link codeRootUnverifiable}. Every value then reads unknown, so no
   * remedy is named, and the verdict recommends and offers nothing: each
   * citation was compared with code that is not known to be the Page's, and
   * every stamp from this clone is refused as a configuration error.
   */
  wrongRepository: boolean;
};

/** What a Page's summary carries about the clone rather than the Page: its `code.root` state. */
export type CloneIdentity = Pick<PagePlacementSummary, "codeRootUnverifiable" | "wrongRepository">;

/**
 * The summary for a Page placement did not run for: incomplete, with no
 * remedy, so the verdict falls back to today's reading.
 */
export const UNPLACED: PagePlacementSummary = Object.freeze({
  trunk: null,
  newer: Object.freeze([]) as unknown as string[],
  shallow: Object.freeze([]) as unknown as string[],
  missing: Object.freeze([]) as unknown as string[],
  incomplete: true,
  codeRootUnverifiable: false,
  wrongRepository: false,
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
 * A Page's **Freshness anchor**: its Revalidation stamp when it has one, else
 * its generation sha (CONTEXT.md, ADR-0040). Every Lag caller goes through this
 * one encoding, so a Revalidation catches a Page up on every surface at once.
 * A surface that read `generated_at_sha` alone would keep counting from before
 * the attestation, and its "revalidate" advice could never clear.
 */
export function freshnessAnchor(frontmatter: {
  generated_at_sha: string | null;
  verified_at_sha?: string | null;
}): string | null {
  return frontmatter.verified_at_sha ?? frontmatter.generated_at_sha ?? null;
}

/**
 * Summarize one Page's evidence values (its Page anchor and every Location
 * commit) from a placement of them. A value the map lacks counts as unplaced.
 * Repeated values are summarized once, in first-seen order. `clone` is the
 * clone's, not the Page's: whether a shallow Wiki repository clone left
 * `code.root` unverified, and whether the clone failed that check.
 */
export function summarizePagePlacement(
  values: readonly string[],
  placed: ReadonlyMap<string, Placement>,
  trunk: string | null,
  clone: CloneIdentity,
): PagePlacementSummary {
  const { codeRootUnverifiable, wrongRepository } = clone;
  const newer: string[] = [];
  const shallow: string[] = [];
  const missing: string[] = [];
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
    else if (placement.class === "absent" && placement.proof === "wiki-repository") {
      missing.push(value);
    } else if (placement.class === "unknown") incomplete = true;
  }
  return { trunk, newer, shallow, missing, incomplete, codeRootUnverifiable, wrongRepository };
}

/**
 * The Checkout remedy a Page's evidence values call for: pull when one is
 * newer than the checkout, else fetch full history when a shallow clone could
 * not place one or could not verify `code.root` (ADR-0059:74), else fetch
 * then confirm when one is absent from a wiki repository's code clone, else
 * none. Among the Page's own values the order is Monotone capture's, so the
 * verdict withholds exactly what I6 would refuse first. Pull wins because it
 * is the cheaper act and may clear the others: the pulled commits often bring
 * the missing history, or the missing value, with them. A human confirmation
 * comes last because it is the only one no checkout move can stand in for.
 *
 * An unverifiable `code.root` is the clone's, not the Page's, and a write
 * meets it before I6: resolveAnchor refuses every stamp from a shallow Wiki
 * repository clone as shallow history. A Page there that also holds a newer
 * value therefore reads pull, as ADR-0059:74 orders the two, while its
 * write is refused for the shallow history first; once pulled, it reads
 * fetch full history. A clone that failed the `code.root` check names no
 * remedy at all: no checkout move fixes a configuration error.
 */
export function checkoutRemedy(summary: PagePlacementSummary): CheckoutRemedy | null {
  if (summary.wrongRepository) return null;
  if (summary.newer.length > 0) return "pull";
  if (summary.shallow.length > 0 || summary.codeRootUnverifiable) return "fetch-full-history";
  if (summary.missing.length > 0) return "fetch-then-confirm";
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
 * How a text that cannot see this clone's layout words the fetch before a
 * Missing-evidence confirmation where the code repository has no main
 * checkout (the user's decision of 2026-09-25): a bare repository with linked
 * worktrees, or a clone whose git dir lives apart from its work tree. Only
 * the git common dir's FETCH_HEAD validates a confirmation, so the fetch then
 * runs against the common dir itself. It completes a clause that has just
 * named the main checkout ("in … main checkout (git fetch <remote>, or …"). A
 * refusal sees the clone, so it names the one command instead
 * (`monotone-capture.ts`); every static text that asks for this fetch
 * (`remedyInstruction`, Lag's `fetch-first`, the reader's labels, the Live
 * endpoint's descriptions) uses this.
 */
export const NO_MAIN_CHECKOUT_FETCH =
  "git --git-dir=<git common dir> fetch <remote> where it has none";

/**
 * How a reader re-points CodeWiki when the clone it reads is not the code
 * repository the wiki documents (`code.root`, ADR-0059:27), for both
 * adapters that resolve a WikiTarget (`target.ts`): the app reads the
 * registry project's path and its Wiki output location, `codewiki-mcp`
 * reads `CODEWIKI_TARGET` and `CODEWIKI_WIKI_DIR`. Either half of the pair
 * may be the wrong one. A clause, so a text can go on ("…, or correct
 * code.root"); `repository` names the code repository to clone.
 */
export function retargetFix(repository: string): string {
  return (
    `point CodeWiki at a clone of ${repository} (the project's path in the app, ` +
    `CODEWIKI_TARGET for codewiki-mcp), or at the wiki that documents this clone (the ` +
    `project's Wiki output location, CODEWIKI_WIKI_DIR)`
  );
}

/**
 * The one wording of each remedy, which every surface prints as is (the
 * verdict's reason, the reader dialog, get_page), so no two can disagree.
 *
 * `fetch-then-confirm` names the main checkout, by the user's decision of
 * 2026-09-25: a Missing-evidence confirmation is validated only against the
 * git common dir's FETCH_HEAD, and git writes a fetch run from a linked
 * worktree into that worktree's own git dir, so such a fetch moves the refs
 * yet never counts. A clone with no main checkout fetches through the common
 * dir ({@link NO_MAIN_CHECKOUT_FETCH}). The fetch names the trunk's remote: a
 * confirmation counts only for a FETCH_HEAD entry naming the Tracking ref's
 * own remote, so a bare `git fetch` in a fork's checkout, or on a branch
 * tracking another remote, would record nothing that counts.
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
    case "fetch-then-confirm":
      return (
        `Fetch the remote that holds ${trunk ?? "the trunk"} in the code repository's main ` +
        `checkout (git fetch <remote>, or ${NO_MAIN_CHECKOUT_FETCH}; a fetch run from a ` +
        "linked worktree does not count), then have a human confirm in CodeWiki that the " +
        `missing evidence was never on ${trunk ?? "the trunk"}, before any write on this Page.`
      );
  }
}
