/**
 * **Lag** (ADR-0041): how much has happened to a Page's cited files since its
 * **Freshness anchor**, counted along the **Trunk**'s first-parent history.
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
 * bounded by the oldest resolvable anchor rather than all history.
 *
 * ### What is cached, and what must never be
 *
 * The parsed trunk history is memoized in process, keyed on the trunk tip sha;
 * the deepest walk read at a tip answers every shallower bound, so a one-Page
 * read after a wiki-wide one re-reads nothing. The Page projection is
 * recomputed every time, from current frontmatter and current policy. A
 * tip-keyed cache of final Page Lag is forbidden and this module does not have
 * one: Revalidation moves a Page's anchor while the code sha stands still, and
 * such a cache would return the old number with total confidence. Nothing is persisted, and in particular nothing
 * reaches `index.json`, which is committed and would carry a number that moves
 * twenty times a day onto another machine.
 *
 * Lag ignores uncommitted work by construction, because it is defined against
 * committed history. Drift reads current file content and covers that delta.
 * Two signals, two sources, neither pretending to cover the other.
 *
 * This module is deliberately **pure and client-safe**: the drift dashboard and
 * the Page banner both render Lag, and a value import of the GitPort here would
 * pull `node:child_process` into the browser bundle and fail the build. The git
 * pass lives in `lag-trunk.ts`, which only the server reaches.
 */

import type { TrunkCommit } from "@/lib/git";

export type TrunkOrder = {
  trunk: string;
  /** Full sha of the trunk tip. */
  tip: string;
  /** Newest-first, index 0 = tip. */
  commits: readonly TrunkCommit[];
  /** Full sha → position in `commits`. Anchors are short and match by prefix. */
  position: ReadonlyMap<string, number>;
  /** True when the walk was cut off, so an unfound anchor may still exist. */
  truncated: boolean;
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
  | {
      kind: "unknown";
      /** Why no numeric claim can be made — shown verbatim to the user. */
      reason: string;
    };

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
  trunk: string,
  commits: TrunkCommit[],
  truncated: boolean,
): TrunkOrder {
  const position = new Map<string, number>();
  commits.forEach((commit, index) => position.set(commit.sha, index));
  return { trunk, tip: commits[0]?.sha ?? "", commits, position, truncated };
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
 * One Page's Lag against an already-built order. Pure: same order and same
 * (anchor, files) in ⇒ same result out, with no I/O.
 *
 * An anchor the order cannot place yields Unknown rather than a guess. That is
 * the whole point of ADR-0040's trunk-only rule: a Page generated on a feature
 * branch holds no position in this total order, and any number invented for it
 * would be a confident lie.
 */
export function projectPageLag(
  order: TrunkOrder,
  page: { anchor: string | null | undefined; files: readonly string[] },
): PageLag {
  if (!page.anchor) {
    return { kind: "unknown", reason: "This Page carries no Freshness anchor." };
  }
  const at = positionOf(order, page.anchor);
  if (at === null) {
    return {
      kind: "unknown",
      reason:
        `Anchor ${page.anchor} is not on ${order.trunk}'s first-parent history` +
        `${order.truncated ? " within the commits read" : ""}. ` +
        `Revalidate or regenerate on ${order.trunk} before trusting a Lag number.`,
    };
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

/** "47 commits over 3 weeks" — Lag is never rendered as a bare number. */
export function formatLag(lag: PageLag): string {
  if (lag.kind === "unknown") return "Lag unknown";
  if (lag.commits === 0) return "up to date with trunk";
  const commits = `${lag.commits} commit${lag.commits === 1 ? "" : "s"}`;
  const span = formatSpan(lag.spanMs);
  // "3 commits today" reads; "3 commits over today" does not.
  return span === "today" ? `${commits} today` : `${commits} over ${span}`;
}
