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
 * - **Percentiles, never sums.** Lag is file-granular, so one broad refactor
 *   counts toward a hundred Pages at once and a sum is dominated by a handful
 *   of sweeping commits. A nearest-rank percentile is a Lag some Page has.
 * - **Lag keeps its span** (ADR-0041: never rendered bare). A distribution has
 *   no single span, so the summary carries two: the maximum Lag with its own
 *   Page's span, and the age of the oldest Freshness anchor at the trunk tip,
 *   which bounds the window every counted commit landed in.
 *
 * Which tip the numbers were measured at, and how that local tip relates to
 * `origin` as of the last fetch, travel beside the summary as a
 * {@link TrunkTip}; this module only words the comparison.
 *
 * Pure and client-safe like `lag.ts`: no I/O, derived per request from rows
 * the dashboard already holds, and never persisted (ADR-0041 Computation).
 */

import type { RefStatus } from "@/lib/drift/classify";
import type { OriginComparison } from "@/lib/git";
import type { FreshnessVerdict, RepairAction } from "./freshness-verdict";
import { freshnessAnchor } from "./lag";

/** As much of a drift dashboard row as the summary reads. */
export type FreshnessSummaryRow = {
  /**
   * The Page's whole Reference count, before any display narrowing; null when
   * the sweep could not read the Page's citations at all (see `drift-payload`).
   */
  citations: number | null;
  generated_at_sha: string | null;
  verified_at_sha?: string | null;
  verdict: Pick<FreshnessVerdict, "drift" | "lag" | "recommended">;
};

export type WikiFreshnessSummary = {
  /**
   * Pages not known to cite nothing: those with at least one Reference, plus
   * those the sweep could not read. The population of every figure below.
   */
  citingPages: number;
  /** Pages left out of every figure because they are known to cite nothing. */
  citingNothing: number;
  /** Of `citingPages`, those the sweep could not check at all. */
  unreadable: number;
  /** Citing Pages whose Freshness verdict recommends a repair action. */
  needAttention: number;
  /** `needAttention`, split by the action each verdict recommends. */
  byAction: Record<RepairAction, number>;
  /** `needAttention`, split by each Page's rolled-up Drift state. */
  byDrift: Record<RefStatus, number>;
  lag: {
    /** Citing Pages with a measured Lag: the percentile population. */
    known: number;
    /** Citing Pages whose Lag cannot be measured. Never folded in as 0. */
    unknown: number;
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

/** The trunk tip a summary's Lag was counted against. */
export type TrunkTip = {
  trunk: string;
  /** Full sha of the local trunk tip (ADR-0040: the local ref, never origin). */
  tip: string;
  /** The tip's commit time, epoch ms. */
  tipAt: number;
  /** Local trunk vs `origin/<trunk>` as of the last fetch; null = no tracking ref. */
  origin: OriginComparison | null;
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
  const byAction: Record<RepairAction, number> = {
    refresh: 0,
    regenerate: 0,
    revalidate: 0,
    investigate: 0,
  };
  const byDrift: Record<RefStatus, number> = { fresh: 0, stale: 0, broken: 0, unknown: 0 };
  const knownLag: number[] = [];
  const knownAnchors: string[] = [];
  let citingPages = 0;
  let unreadable = 0;
  let needAttention = 0;
  let unknown = 0;
  let max: { commits: number; spanMs: number } | null = null;
  let oldest: { sha: string; anchoredAt: number } | null = null;

  for (const row of rows) {
    // Only a known zero leaves a Page out. An unreadable row (null) stays in,
    // so its Unknown verdict reaches the attention count and the Unknown Lag.
    if (row.citations === 0) continue;
    citingPages += 1;
    if (row.citations === null) unreadable += 1;

    const { recommended, drift, lag } = row.verdict;
    if (recommended !== null) {
      needAttention += 1;
      byAction[recommended] += 1;
      byDrift[drift] += 1;
    }

    if (lag.kind === "unknown") {
      unknown += 1;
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
        ageMs: opts.tipAt === null ? null : Math.max(0, opts.tipAt - found.anchoredAt),
        pages: knownAnchors.filter((anchor) => sameCommit(anchor, found.sha)).length,
      }
    : null;

  return {
    citingPages,
    citingNothing: rows.length - citingPages,
    unreadable,
    needAttention,
    byAction,
    byDrift,
    lag: {
      known: knownLag.length,
      unknown,
      p50: nearestRank(knownLag, 50),
      p90: nearestRank(knownLag, 90),
      max,
    },
    oldestAnchor,
  };
}

/**
 * The origin comparison in words. Deliberately not "N commits behind": that
 * phrase is on Lag's _Avoid_ list, and here it would also read as a claim
 * about the wiki rather than about which code this clone measured. "As of last
 * fetch" is part of the sentence, not decoration: CodeWiki never fetches
 * (ADR-0040), so a "matches" can be as old as the clone's last `git fetch`.
 */
export function describeOriginComparison(trunk: string, origin: OriginComparison): string {
  const local = `local ${trunk}`;
  const { remoteRef, originOnly, localOnly } = origin;
  const body =
    originOnly === 0 && localOnly === 0
      ? `${local} matches ${remoteRef}`
      : localOnly === 0
        ? `${local} is ${firstParentCommits(originOnly)} older than ${remoteRef}`
        : originOnly === 0
          ? `${local} is ${firstParentCommits(localOnly)} newer than ${remoteRef}`
          : `${local} and ${remoteRef} have diverged: ${firstParentCommits(localOnly)} ` +
            `only on ${local}, ${originOnly} only on ${remoteRef}`;
  return `${body} (as of last fetch)`;
}

/**
 * The trunk tip, abbreviated as long as git abbreviated HEAD. `rev-parse
 * --short` grows past 7 characters in a larger repository, so a fixed
 * `.slice(0, 7)` could name one commit two ways on one screen; every surface
 * that prints the tip beside HEAD abbreviates it here.
 */
export function abbreviateTip(tip: string, headSha: string | null): string {
  return tip.slice(0, Math.max(7, headSha?.length ?? 0));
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

/** Anchors are stored short or full; two name one commit when one prefixes the other. */
function sameCommit(a: string, b: string): boolean {
  const left = a.trim().toLowerCase();
  const right = b.trim().toLowerCase();
  return left.startsWith(right) || right.startsWith(left);
}
