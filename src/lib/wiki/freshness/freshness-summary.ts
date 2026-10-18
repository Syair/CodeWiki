/**
 * The wiki-wide freshness summary: the drift dashboard's one-strip answer to
 * "how far behind is this wiki?" (ADR-0041, amended 2026-09-23).
 *
 * ### Page-centric, because the question is
 *
 * "The wiki is N commits behind" is the obvious headline and is wrong three
 * ways. It depends on which anchor you pick (on this repo's own wiki: 1, 34 or
 * 146 commits for the newest, median and oldest anchors). It counts commits
 * that touched nothing any Page cites, which is why CONTEXT.md lists "commits
 * behind" under Lag's _Avoid_. And its union form, "trunk commits some Page
 * has not caught up to", is the commit ledger ADR-0041 rejected with its rows
 * removed. So every figure here is a count of Pages or a statistic over
 * per-Page Lag, each read from the same Freshness verdict the rows show.
 *
 * ### The honesty rules
 *
 * - **Pages that cite nothing are left out of every figure**, and how many
 *   were left out is reported. Such a Page projects Lag 0 trivially; counting
 *   it would flatter the wiki with Pages nothing was ever checked for.
 * - **A Page the sweep could not read is not a Page citing nothing.** Its
 *   citation count is unknown, not 0, so it stays in every figure (its
 *   verdict is Unknown drift and Unknown Lag) and is also counted on its own.
 *   Leaving it out would hide exactly the Pages that most need a look.
 * - **Unknown Lag is counted apart, never as 0** (ADR-0040): an anchor off the
 *   Trunk's first-parent line holds no position, so no number exists for it.
 *   It is split by cause too, since "off trunk" asks for a Revalidation and
 *   "no trunk" or "shallow clone" ask for nothing a Page can do.
 * - **A Page under a Checkout remedy is counted apart** (ADR-0059): its
 *   verdict recommends nothing because this checkout cannot judge it, so it is
 *   not in the attention count unless it is Broken, and the remedy counts say
 *   how many Pages wait on a pull or a fetch.
 * - **A Page read in a clone that failed the `code.root` check is counted
 *   apart too** (ADR-0059:27): every figure about it describes code that is
 *   not known to be its own, so its verdict recommends nothing, Broken
 *   included, and it joins no attention count.
 * - **Percentiles, never sums.** Lag is file-granular, so one broad refactor
 *   counts toward a hundred Pages at once and a sum is dominated by a handful
 *   of sweeping commits. A nearest-rank percentile is a Lag some Page has.
 * - **Lag keeps its span** (ADR-0041: never rendered bare). A distribution has
 *   no single span, so the summary carries two: the maximum Lag with its own
 *   Page's span, and the age of the oldest Freshness anchor at the trunk tip,
 *   which bounds the window every counted commit landed in.
 * - **Area Pages are measured apart** (ADR-0048). An Area overview cites its
 *   whole subsystem loosely, so almost every commit under it counts toward its
 *   Lag, and its Drift rolls up coarsely. Pooled with content Pages, a handful
 *   of Areas would own the top of the distribution and much of the attention
 *   count, and the percentiles would describe the Areas rather than the Pages
 *   a reader relies on for detail. The headline figures are content Pages;
 *   the Areas get the same figures of their own beside them.
 *
 * Which **Trunk basis** tip the numbers were measured at (ADR-0059), and how
 * the local trunk relates to the clone's **Tracking ref** as of its last
 * fetch, travel beside the summary as a {@link TrunkBasisReading}; this module
 * only words the comparison.
 *
 * Pure and client-safe like `lag.ts`: no I/O, derived per request from rows
 * the dashboard already holds, and never persisted (ADR-0041 Computation).
 */

import type { RefStatus } from "@/lib/drift/classify";
import type { TrackingRefComparison } from "@/lib/git";
import type { FreshnessVerdict, RepairAction } from "./freshness-verdict";
import { formatSpan, freshnessAnchor, type LagUnknownCause } from "./lag";
import type { CheckoutRemedy } from "@/lib/wiki/citations/placement-summary";
import type { Role } from "@/lib/wiki/page/schema";

/** As much of a drift dashboard row as the summary reads. */
export type FreshnessSummaryRow = {
  /**
   * The Page's whole Reference count, before any display narrowing; null when
   * the sweep could not read the Page's citations at all (see `drift-payload`).
   */
  citations: number | null;
  /**
   * The Page's Role (ADR-0032). Only `area` is set apart. A Page whose Role
   * could not be read stays with the content Pages, content being what every
   * unstamped Page outside the overview lens infers.
   */
  role?: Role | null;
  generated_at_sha: string | null;
  verified_at_sha?: string | null;
  verdict: Pick<FreshnessVerdict, "drift" | "lag" | "recommended" | "remedy" | "wrongRepository">;
};

/** The figures one population of citing Pages reports. */
export type FreshnessFigures = {
  /**
   * Pages of this population not known to cite nothing: those with at least
   * one Reference, plus those the sweep could not read. The population of
   * every figure below.
   */
  citingPages: number;
  /** Of `citingPages`, those the sweep could not check at all. */
  unreadable: number;
  /** Citing Pages whose Freshness verdict recommends a repair action. */
  needAttention: number;
  /** `needAttention`, split by the action each verdict recommends. */
  byAction: Record<RepairAction, number>;
  /** `needAttention`, split by each Page's rolled-up Drift state. */
  byDrift: Record<RefStatus, number>;
  /**
   * Citing Pages whose verdict names a Checkout remedy, by remedy. Counted
   * apart from `needAttention`, which a remedy Page joins only when Broken.
   */
  byRemedy: Record<CheckoutRemedy, number>;
  /**
   * Citing Pages read in a clone that failed the Wiki repository's
   * `code.root` check (ADR-0059:27). Counted apart from `needAttention`,
   * which none of them joins: the fix is the clone's configuration.
   */
  wrongRepository: number;
  lag: {
    /** Citing Pages with a measured Lag: the percentile population. */
    known: number;
    /** Citing Pages whose Lag cannot be measured. Never folded in as 0. */
    unknown: number;
    /** `unknown`, split by cause; a cause no Page reads is absent. */
    unknownByCause: Partial<Record<LagUnknownCause, number>>;
    /** Nearest-rank percentiles of the known Lag; null when none is known. */
    p50: number | null;
    p90: number | null;
    /** The largest known Lag, with that Page's own span. */
    max: { commits: number; spanMs: number } | null;
  };
  /** The oldest Freshness anchor among citing Pages with a known Lag. */
  oldestAnchor: {
    sha: string;
    /** From the anchor commit to the trunk tip; null when the tip time is unknown. */
    ageMs: number | null;
    /** Citing Pages pinned to that same commit. */
    pages: number;
  } | null;
};

/**
 * The wiki-wide summary. Its own figures are the **content Pages**, together
 * with the rare Category that cites code, which ADR-0048 holds to the same
 * fine-grained rule; `areas` carries the Area Pages' figures apart.
 */
export type WikiFreshnessSummary = FreshnessFigures & {
  /** Pages of any Role left out of every figure because they cite nothing. */
  citingNothing: number;
  /** Area Pages, measured apart so they cannot dominate the headline (ADR-0048). */
  areas: FreshnessFigures;
};

/**
 * The **Trunk basis** a summary's Lag was counted on (ADR-0059): the Tracking
 * ref when the local trunk is absent or behind it, else the local trunk.
 */
export type TrunkBasisReading = {
  trunk: string;
  /** The basis ref: `origin/main` for the Tracking ref, `main` for the local trunk. */
  ref: string;
  /** `<ref>@<sha>`: the name every figure counted on this basis carries. */
  label: string;
  /** Full sha of the basis tip the Lag walk was pinned to. */
  tip: string;
  /** The tip's commit time, epoch ms. */
  tipAt: number;
  /**
   * The wall-clock time the tip was read, epoch ms. The fetch age is worded
   * relative to it rather than to the reader's clock, so a server render and
   * its hydration print the same words.
   */
  measuredAt: number;
  /** A local basis's first-parent commits the Tracking ref lacks; null otherwise. */
  unpushed: number | null;
  /** The local trunk's tip as placement read it; null when the clone has none. */
  local: { tip: string } | null;
  /**
   * The local trunk against the clone's Tracking ref as of its last fetch,
   * each side pinned to the tip placement read; null when either is missing.
   */
  tracking: TrackingRefComparison | null;
  /**
   * What else qualifies the basis, one phrase each: `no local main`, and in a
   * Wiki repository `code identity unverifiable (shallow)` or `code identity
   * not recorded` (ADR-0059:27).
   */
  facts: string[];
  /**
   * The one configuration error of a clone that is not the code repository
   * this wiki records (`code.root`, ADR-0059:27), naming `CODEWIKI_TARGET`;
   * null otherwise. A surface prints it in place of the basis label: every
   * figure counted here is about another repository's trunk.
   */
  identityError: string | null;
};

/** Every repair action, in the verdict's own order: the summary's display order. */
export const REPAIR_ACTIONS: readonly RepairAction[] = [
  "refresh",
  "regenerate",
  "revalidate",
  "investigate",
];

/**
 * Summarize the wiki's freshness from its dashboard rows.
 *
 * `tipAt` is the trunk tip's commit time, the instant every Lag was counted
 * up to. The oldest anchor's age is measured to it rather than to the wall
 * clock, so a clone whose local trunk has not moved in a month reports the
 * window its numbers actually cover.
 */
export function summarizeWikiFreshness(
  rows: readonly FreshnessSummaryRow[],
  opts: { tipAt: number | null },
): WikiFreshnessSummary {
  // Only a known zero leaves a Page out. An unreadable row (null) stays in,
  // so its Unknown verdict reaches the attention count and the Unknown Lag.
  const citing = rows.filter((row) => row.citations !== 0);
  return {
    ...figures(
      citing.filter((row) => row.role !== "area"),
      opts.tipAt,
    ),
    citingNothing: rows.length - citing.length,
    areas: figures(
      citing.filter((row) => row.role === "area"),
      opts.tipAt,
    ),
  };
}

/** Fold one population of citing Pages into its figures. */
function figures(rows: readonly FreshnessSummaryRow[], tipAt: number | null): FreshnessFigures {
  const byAction: Record<RepairAction, number> = {
    refresh: 0,
    regenerate: 0,
    revalidate: 0,
    investigate: 0,
  };
  const byDrift: Record<RefStatus, number> = { fresh: 0, stale: 0, broken: 0, unknown: 0 };
  const byRemedy: Record<CheckoutRemedy, number> = {
    pull: 0,
    "fetch-full-history": 0,
    "fetch-then-confirm": 0,
  };
  const unknownByCause: Partial<Record<LagUnknownCause, number>> = {};
  const knownLag: number[] = [];
  const knownAnchors: string[] = [];
  let unreadable = 0;
  let wrongRepository = 0;
  let needAttention = 0;
  let unknown = 0;
  let max: { commits: number; spanMs: number } | null = null;
  let oldest: { sha: string; anchoredAt: number } | null = null;

  for (const row of rows) {
    if (row.citations === null) unreadable += 1;

    const { recommended, drift, lag, remedy } = row.verdict;
    if (recommended !== null) {
      needAttention += 1;
      byAction[recommended] += 1;
      byDrift[drift] += 1;
    }
    if (remedy !== null) byRemedy[remedy] += 1;
    if (row.verdict.wrongRepository) wrongRepository += 1;

    if (lag.kind === "unknown") {
      unknown += 1;
      unknownByCause[lag.cause] = (unknownByCause[lag.cause] ?? 0) + 1;
      continue;
    }
    knownLag.push(lag.commits);
    // Ties keep the longer span, so the headline never understates how long
    // the worst churn has been accumulating.
    if (
      max === null ||
      lag.commits > max.commits ||
      (lag.commits === max.commits && lag.spanMs > max.spanMs)
    ) {
      max = { commits: lag.commits, spanMs: lag.spanMs };
    }
    const anchor = freshnessAnchor(row);
    if (anchor && lag.anchoredAt !== null) {
      knownAnchors.push(anchor);
      if (oldest === null || lag.anchoredAt < oldest.anchoredAt) {
        oldest = { sha: anchor, anchoredAt: lag.anchoredAt };
      }
    }
  }

  knownLag.sort((a, b) => a - b);
  const found = oldest;
  const oldestAnchor = found
    ? {
        sha: found.sha,
        ageMs: tipAt === null ? null : Math.max(0, tipAt - found.anchoredAt),
        pages: knownAnchors.filter((anchor) => sameCommit(anchor, found.sha)).length,
      }
    : null;

  return {
    citingPages: rows.length,
    unreadable,
    needAttention,
    byAction,
    byDrift,
    byRemedy,
    wrongRepository,
    lag: {
      known: knownLag.length,
      unknown,
      unknownByCause,
      p50: nearestRank(knownLag, 50),
      p90: nearestRank(knownLag, 90),
      max,
    },
    oldestAnchor,
  };
}

/**
 * The Tracking-ref comparison in words. Deliberately not "N commits behind":
 * that phrase is on Lag's _Avoid_ list, and here it would also read as a claim
 * about the wiki rather than about which code this clone measured. The fetch
 * time is part of the sentence, not decoration: CodeWiki never fetches
 * (ADR-0040), so a "matches" is only as recent as the clone's last `git
 * fetch`, and saying how long ago that was is what stops a month-old match
 * from reading as current. `now` is the moment the comparison was read.
 */
export function describeTrackingComparison(
  trunk: string,
  comparison: TrackingRefComparison,
  now: number,
): string {
  const local = `local ${trunk}`;
  const { trackingRef, trackingOnly, localOnly } = comparison;
  const body =
    trackingOnly === 0 && localOnly === 0
      ? `${local} matches ${trackingRef}`
      : localOnly === 0
        ? `${local} is ${firstParentCommits(trackingOnly)} older than ${trackingRef}`
        : trackingOnly === 0
          ? `${local} is ${firstParentCommits(localOnly)} newer than ${trackingRef}`
          : `${local} and ${trackingRef} have diverged: ${firstParentCommits(localOnly)} ` +
            `only on ${local}, ${trackingOnly} only on ${trackingRef}`;
  const asOf =
    comparison.fetchedAt === null
      ? "as of last fetch"
      : `as of fetch ${fetchAge(Math.max(0, now - comparison.fetchedAt))}`;
  return `${body} (${asOf})`;
}

/** "5 minutes ago", "3 hours ago", "2 weeks ago": how long since the last fetch. */
function fetchAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "under a minute ago";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  return `${formatSpan(ms)} ago`;
}

function firstParentCommits(count: number): string {
  return `${count} first-parent commit${count === 1 ? "" : "s"}`;
}

/** Nearest-rank percentile of an ascending list: always a value some Page has. */
function nearestRank(sorted: readonly number[], percentile: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.ceil((percentile / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

/**
 * Anchors are stored short or full; two name one commit when one prefixes the
 * other. The one comparison for a stored sha against another stored or
 * printed one, so a 12-character HEAD beside a 7-character anchor of the same
 * commit never reads as two commits.
 */
export function sameCommit(a: string, b: string): boolean {
  const left = a.trim().toLowerCase();
  const right = b.trim().toLowerCase();
  // An empty value names no commit, though every string starts with it.
  if (!left || !right) return false;
  return left.startsWith(right) || right.startsWith(left);
}
