/**
 * **Lag** (ADR-0041): how much has happened to a Page's cited files since its
 * **Freshness anchor**, counted along the **Trunk basis**'s first-parent
 * history (ADR-0059).
 *
 * Drift answers *whether* cited code changed; Lag answers *how much churn
 * surrounds it*. Neither is the other, and Lag is deliberately never a verdict
 * on its own: it counts at **file** granularity, so a Page citing one symbol of
 * a busy file accrues Lag from commits that never touched that symbol. It is an
 * upper bound on relevance, and {@link freshnessVerdict} only ever uses it to
 * escalate a decision Drift already made.
 *
 * ### Why the projection is over the whole wiki
 *
 * One `git log --first-parent --name-only` pass yields both the total commit
 * order and each commit's touched files; every Page's Lag is then a hash-map
 * slice of that one result. Per-page git is the mistake, not the cost — a few
 * hundred Pages would mean a few hundred subprocesses per render. The walk is
 * bounded by the oldest anchor placement put on the basis line, and grows past
 * that only while an anchor holds no position in it, rather than reading all
 * history.
 *
 * ### What is cached, and what must never be
 *
 * The parsed basis history is memoized in process, keyed on the basis tip and
 * the clone's shallow digest; the deepest walk read at a tip answers every
 * shallower bound, so a one-Page read after a wiki-wide one re-reads nothing.
 * The Page projection is recomputed every time, from current frontmatter and
 * current policy. A tip-keyed cache of final Page Lag is forbidden and this
 * module does not have one: Revalidation moves a Page's anchor while the code
 * sha stands still, and such a cache would return the old number with total
 * confidence. Nothing is persisted, and in particular nothing reaches
 * `index.json`, which is committed and would carry a number that moves twenty
 * times a day onto another machine.
 *
 * Lag ignores uncommitted work by construction, because it is defined against
 * committed history. Drift reads current file content and covers that delta.
 * Two signals, two sources, neither pretending to cover the other.
 *
 * This module is deliberately **pure and client-safe**: the drift dashboard and
 * the Page banner both render Lag, and a value import of the GitPort here would
 * pull `node:child_process` into the browser bundle and fail the build. The git
 * pass lives in `lag-trunk.ts`, which only the server reaches; the imports
 * below are types only, apart from one wording from `placement-summary.ts`,
 * which is pure and client-safe too.
 */

import type { TrunkCommit } from "@/lib/git";
import type { TrunkBasis } from "@/lib/wiki/citations/evidence-placement";
import { NO_MAIN_CHECKOUT_FETCH, type Placement } from "@/lib/wiki/citations/placement-summary";

export type TrunkOrder = {
  trunk: string;
  /**
   * The **Trunk basis** the order was walked on (ADR-0059): its ref, its
   * pinned tip and its label, which every figure counted here names.
   */
  basis: TrunkBasis;
  /** Full sha of the basis tip the walk was pinned to. */
  tip: string;
  /** Newest-first, index 0 = tip. */
  commits: readonly TrunkCommit[];
  /** Full sha → position in `commits`. */
  position: ReadonlyMap<string, number>;
  /** True when the walk was cut off, so an unfound anchor may still exist. */
  truncated: boolean;
  /**
   * The clone's `code.root` configuration error (ADR-0059:27), which a Lag
   * of `wrong-repository` quotes; null in a clone of the right repository.
   */
  identityError: string | null;
};

/**
 * Why a Page has no Lag number. Each cause has exactly one wording, built by
 * {@link lagUnknown}, so every surface prints the same bytes.
 */
export type LagUnknownCause =
  /** The Page stores no Freshness anchor. */
  | "no-anchor"
  /**
   * The anchor is not on the basis line: off-trunk, or absent from an in-repo
   * clone, which proves it off-trunk (ADR-0040:19), or absent in a deployment
   * shape CodeWiki could not decide, which has no fetch-first path.
   */
  | "off-line"
  /**
   * The anchor is absent from a wiki repository's code clone, where it may
   * simply be newer than the last fetch (ADR-0059).
   */
  | "fetch-first"
  /** The anchor is newer than HEAD on a line the basis does not hold. */
  | "checkout-behind"
  /** The anchor lies past this shallow clone's boundary. */
  | "fetch-full-history"
  /**
   * The clone is not the code repository this Wiki repository records
   * (`code.root`, ADR-0059:27), so no trunk commit it holds counts. Not a
   * recovery cause: a Revalidation or regeneration there would be refused.
   */
  | "wrong-repository"
  /** No Trunk basis: no trunk found, or its configuration is wrong. */
  | "no-trunk"
  /** git is below the floor the walk's `--diff-merges=first-parent` needs. */
  | "git-too-old"
  /** The walk would fetch trees: a `tree:*` or unrecognised partial clone. */
  | "history-unreadable"
  | "git-timed-out"
  | "failed";

/** A Lag that cannot be claimed, with its cause and the words for it. */
export type UnknownLag = {
  kind: "unknown";
  cause: LagUnknownCause;
  /** Why no numeric claim can be made — shown verbatim to the user. */
  reason: string;
};

export type PageLag =
  | {
      kind: "known";
      /** Trunk commits after the anchor that touched a file this Page cites. */
      commits: number;
      /** Elapsed time those commits span, in ms. Lag is never shown bare. */
      spanMs: number;
      /** When the anchor commit landed, epoch ms; null if it is the tip. */
      anchoredAt: number | null;
    }
  | UnknownLag;

/** What each cause's wording names. */
export type LagUnknownContext = {
  "no-anchor": Record<string, never>;
  /** `trunk` is the order's trunk name, never the basis ref: today's wording. */
  "off-line": { anchor: string; trunk: string; truncated: boolean };
  "fetch-first": { anchor: string; trunk: string };
  "checkout-behind": { anchor: string; trunk: string; basis: string };
  "fetch-full-history": { anchor: string };
  /** The configuration error, quoted; null when the caller had none to give. */
  "wrong-repository": { identityError: string | null };
  /** A configuration error is quoted; with none, the trunk was simply not found. */
  "no-trunk": { configError: string | null };
  /** `floor` as `2.31.0`; `version` as `2.30.1`, null when unreadable. */
  "git-too-old": { floor: string; version: string | null };
  /** The clone's partial-clone filters, as placement read them. */
  "history-unreadable": { filters: readonly string[] };
  /**
   * The basis label when its walk failed; null when git failed before any
   * walk: reading the trunk's tips or the clone's partial-clone filters.
   */
  "git-timed-out": { basis: string | null };
  failed: { basis: string | null };
};

/**
 * How the `off-line` wording's last sentence begins: ADR-0040:19's recovery,
 * which asks for a Revalidation or regeneration, both stamping actions.
 * Named once so {@link describeLag} can leave that sentence out where no
 * stamping action is offered, without a second wording of the fact before it.
 */
const OFF_LINE_RECOVERY = "Revalidate or regenerate on ";

/**
 * The one wording of each {@link LagUnknownCause}: the single table every
 * surface's Lag Unknown text comes from. The `off-line` text, and `no-trunk`
 * without a configuration error, are the bytes Lag has always printed, which
 * the dogfood golden and the verdict's recovery advice depend on.
 */
const LAG_UNKNOWN_WORDING: { [C in LagUnknownCause]: (ctx: LagUnknownContext[C]) => string } = {
  "no-anchor": () => "This Page carries no Freshness anchor.",
  "off-line": ({ anchor, trunk, truncated }) =>
    `Anchor ${anchor} is not on ${trunk}'s first-parent history` +
    `${truncated ? " within the commits read" : ""}. ` +
    `${OFF_LINE_RECOVERY}${trunk} before trusting a Lag number.`,
  // Names the main checkout, or the common dir where there is none, as every
  // text asking for a fetch before a Missing-evidence confirmation does (the
  // user's decision of 2026-09-25): only the common dir's FETCH_HEAD
  // validates one. It asks for no stamping action, so the verdict's
  // withholding of them needs no cut here.
  "fetch-first": ({ anchor, trunk }) =>
    `Anchor ${anchor} is not in this clone of the code repository. Fetch first, in the code ` +
    `repository's main checkout (or ${NO_MAIN_CHECKOUT_FETCH}); if still missing it was ` +
    `never on ${trunk}.`,
  "checkout-behind": ({ anchor, trunk, basis }) =>
    `Anchor ${anchor} is newer than this checkout and not on ${basis}'s first-parent ` +
    `history. Pull ${trunk} in the code repository before trusting a Lag number.`,
  "fetch-full-history": ({ anchor }) =>
    `Anchor ${anchor} cannot be placed in this shallow clone. Fetch full history ` +
    `(git fetch --unshallow) in the code repository before trusting a Lag number.`,
  "wrong-repository": ({ identityError }) =>
    identityError === null
      ? "This clone is not the code repository this wiki documents, so no Lag can be counted."
      : `No Lag can be counted here. ${identityError}`,
  "no-trunk": ({ configError }) =>
    configError === null
      ? "No Trunk history is available here — Lag is defined against committed " +
        "trunk commits, and this target has none CodeWiki can read."
      : `No Trunk history is available here, because the trunk cannot be resolved. ${configError}`,
  "git-too-old": ({ floor, version }) =>
    `Counting Lag needs git ${floor} or newer, and ` +
    `${version === null ? "this git's version could not be read" : `this git is ${version}`}.`,
  "history-unreadable": ({ filters }) =>
    `Lag reads which files each trunk commit touched, and in this partial clone ` +
    `(filter: ${filters.join(", ")}) that would fetch trees from the remote, which ` +
    `CodeWiki never does. Re-clone blobless (--filter=blob:none) or full to measure Lag.`,
  "git-timed-out": ({ basis }) =>
    `Git timed out reading ${basis === null ? "the Trunk" : `the Trunk history on ${basis}`}, ` +
    `so no Lag can be counted this time. Retry, or raise CODEWIKI_GIT_HISTORY_TIMEOUT_MS.`,
  failed: ({ basis }) =>
    basis === null
      ? "Lag could not be computed for this Page."
      : `Git could not read the Trunk history on ${basis}, so no Lag can be counted.`,
};

/** A Lag Unknown for `cause`, worded by the one table. */
export function lagUnknown<C extends LagUnknownCause>(
  cause: C,
  ctx: LagUnknownContext[C],
): UnknownLag {
  return { kind: "unknown", cause, reason: LAG_UNKNOWN_WORDING[cause](ctx) };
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

/* ------------------------------------------------------------------------- */
/* Projection                                                                */
/* ------------------------------------------------------------------------- */

/** Build the indexed order from a raw history. Shared with `lag-trunk`. */
export function indexTrunkOrder(
  basis: TrunkBasis,
  commits: TrunkCommit[],
  truncated: boolean,
  identityError: string | null = null,
): TrunkOrder {
  const position = new Map<string, number>();
  commits.forEach((commit, index) => position.set(commit.sha, index));
  return { trunk: basis.trunk, basis, tip: basis.tip, commits, position, truncated, identityError };
}

/** Position of a (possibly short) anchor sha in the order, or null. */
export function positionOf(order: TrunkOrder, anchor: string): number | null {
  const wanted = anchor.trim().toLowerCase();
  if (!wanted) return null;
  const exact = order.position.get(wanted);
  if (exact !== undefined) return exact;
  for (const [sha, index] of order.position) {
    if (sha.startsWith(wanted)) return index;
  }
  return null;
}

/**
 * Where `order` puts a Page's anchor, read exactly as {@link projectPageLag}
 * reads it; null when the anchor holds no position there. A value placed on a
 * line (or newer) is looked up by the full sha git printed, exactly; one with
 * no placement, or one placement could not decide, by prefix, as it always
 * was; every other class holds no position on any walk. So does a value of a
 * clone that is another repository (`wrong-repository`): a prefix of it
 * matched on that repository's trunk would be a number about unrelated code.
 * `lag-trunk` grows its walk on this, so the depth it reads and the
 * projection agree.
 */
export function anchorPosition(
  order: TrunkOrder,
  anchor: string,
  placement?: Placement,
): number | null {
  if (isWrongRepository(placement)) return null;
  if (placement === undefined || placement.class === "unknown") return positionOf(order, anchor);
  if (placement.class === "line" || placement.class === "newer") {
    return order.position.get(placement.full) ?? null;
  }
  return null;
}

/** A value placed in a clone that is not the code repository the wiki records. */
export function isWrongRepository(placement: Placement | undefined): boolean {
  return placement?.class === "unknown" && placement.cause === "wrong-repository";
}

/**
 * One Page's Lag against an already-built order. Pure: same order, same
 * (anchor, files) and same placement in ⇒ same result out, with no I/O.
 *
 * An anchor the order cannot place yields Unknown rather than a guess. That is
 * the whole point of ADR-0040's trunk-only rule: a Page generated on a feature
 * branch holds no position in this total order, and any number invented for it
 * would be a confident lie.
 *
 * With `placement`, the anchor's **Evidence placement** (ADR-0059) decides:
 * a value placed on a line is looked up by the full sha git printed, exactly,
 * and every other class names its own cause. A newer value on the basis line
 * still has a position and so a number: Lag counts trunk commits, which do not
 * depend on where HEAD is. Without a placement, or with one that could not
 * decide (`unknown`), the anchor is matched by prefix as it always was, except
 * in a clone of another repository (`wrong-repository`), which has no Lag.
 */
export function projectPageLag(
  order: TrunkOrder,
  page: { anchor: string | null | undefined; files: readonly string[] },
  placement?: Placement,
): PageLag {
  if (!page.anchor) return lagUnknown("no-anchor", {});
  const anchor = page.anchor;
  // Before the prefix fallback every other `unknown` gets: a mis-pointed
  // CODEWIKI_TARGET must never be matched by prefix (ADR-0059:27).
  if (isWrongRepository(placement)) {
    return lagUnknown("wrong-repository", { identityError: order.identityError });
  }
  if (placement?.class === "shallow") return lagUnknown("fetch-full-history", { anchor });

  const at = anchorPosition(order, anchor, placement);
  if (at === null && placement?.class === "newer") {
    // Newer than HEAD on the line the basis does not hold: a diverged local
    // basis. The number exists only after a pull brings the two together.
    return lagUnknown("checkout-behind", { anchor, trunk: order.trunk, basis: order.basis.label });
  }
  if (at === null && placement?.class === "absent" && placement.proof === "wiki-repository") {
    // Absent from a wiki repository's code clone: possibly newer than its
    // last fetch, so not yet ADR-0040:19's recovery (ADR-0059).
    return lagUnknown("fetch-first", { anchor, trunk: order.trunk });
  }
  if (at === null) {
    // Off-line, and absent from an in-repo clone, which proves it off-trunk:
    // ADR-0040:19's recovery. Absent in a shape CodeWiki could not decide
    // (`undecided`) reads here too, as every absence did before
    // fetch-first: no fetch or confirmation is taken there, and the stamping
    // write this recovery asks for names the layout error when refused.
    return lagUnknown("off-line", { anchor, trunk: order.trunk, truncated: order.truncated });
  }

  const cited = new Set(page.files.map((file) => file.replace(/\\/g, "/")));
  let commits = 0;
  let oldest: number | null = null;
  // Newest-first, so everything before `at` landed after the anchor.
  for (let index = 0; index < at; index += 1) {
    const commit = order.commits[index];
    if (!commit.files.some((file) => cited.has(file))) continue;
    commits += 1;
    oldest = commit.committedAt;
  }
  const anchoredAt = order.commits[at]?.committedAt ?? null;
  const newest = order.commits[0]?.committedAt ?? 0;
  return {
    kind: "known",
    commits,
    // The span the *counted* commits cover, so "47 commits over 3 weeks" reads
    // as the churn's own duration rather than the wall-clock since generation.
    spanMs: commits === 0 || oldest === null ? 0 : Math.max(0, newest - oldest),
    anchoredAt,
  };
}

/* ------------------------------------------------------------------------- */
/* Presentation                                                              */
/* ------------------------------------------------------------------------- */

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A rough, honest span: the bare commit count is uninterpretable alone.
 * Exported so the wiki-wide summary renders its spans in the same units as
 * every per-Page Lag beside it.
 */
export function formatSpan(ms: number): string {
  const days = Math.round(ms / DAY_MS);
  if (days <= 0) return "today";
  if (days === 1) return "1 day";
  if (days < 14) return `${days} days`;
  if (days < 60) return `${Math.round(days / 7)} weeks`;
  if (days < 730) return `${Math.round(days / 30)} months`;
  return `${Math.round(days / 365)} years`;
}

/**
 * A Page's Lag in words beside its verdict: a known one formatted with its
 * span, an unknown one in its cause's wording.
 *
 * Under a **Checkout remedy** (ADR-0059) the verdict offers no stamping
 * action, because this checkout cannot judge the Page. An `off-line` reason
 * ends by asking for a Revalidation or regeneration, which would then sit
 * beside a verdict that withholds both, so that sentence is left out and the
 * fact before it kept; the remedy's own instruction says what to do first.
 * Every other cause's wording asks for nothing a remedy withholds.
 */
export function describeLag(lag: PageLag, opts: { underRemedy: boolean }): string {
  if (lag.kind === "known") return formatLag(lag);
  if (!opts.underRemedy || lag.cause !== "off-line") return lag.reason;
  const recovery = lag.reason.lastIndexOf(` ${OFF_LINE_RECOVERY}`);
  return recovery < 0 ? lag.reason : lag.reason.slice(0, recovery);
}

/** "47 commits over 3 weeks" — Lag is never rendered as a bare number. */
export function formatLag(lag: PageLag): string {
  if (lag.kind === "unknown") return "Lag unknown";
  if (lag.commits === 0) return "up to date with trunk";
  const commits = `${lag.commits} commit${lag.commits === 1 ? "" : "s"}`;
  const span = formatSpan(lag.spanMs);
  // "3 commits today" reads; "3 commits over today" does not.
  return span === "today" ? `${commits} today` : `${commits} over ${span}`;
}
