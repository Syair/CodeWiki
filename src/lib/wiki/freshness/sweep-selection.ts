import type { DriftDashboardRow } from "./drift-payload";
import type { RepairAction } from "./freshness-verdict";

/**
 * Which Pages a sweep refreshes, decided from the Freshness verdict alone
 * (P6): exactly those whose verdict recommends `refresh`. A Stale Page whose
 * Lag sends it to regenerate, a Broken one, one held by a Checkout remedy and
 * one read in a mis-pointed clone all recommend something else or nothing,
 * so none is refreshed by a sweep, however it is named. The verdict is the
 * one answer every surface gives (ADR-0041); a sweep never second-guesses it.
 */
export type SweepSelection = {
  /** The Pages to refresh, in the order a capped run spends its budget on them. */
  selected: SweepCandidate[];
  /** Named with `pages` but not refreshed, each with why. */
  skipped: { slug: string; reason: SkipReason }[];
  /** Eligible, but past `maxPages`. */
  deferred: SweepCandidate[];
};

export type SweepCandidate = {
  slug: string;
  staleRatio: number;
  /** Known Lag in commits; null when Lag is Unknown. */
  lagCommits: number | null;
};

export type SkipReason =
  | { kind: "not-found" }
  | { kind: "recommends"; action: RepairAction | null; headline: string };

export function selectSweep(
  rows: readonly DriftDashboardRow[],
  opts: { pages?: readonly string[]; maxPages?: number } = {},
): SweepSelection {
  const bySlug = new Map(rows.map((row) => [row.slug, row]));
  const skipped: SweepSelection["skipped"] = [];
  let pool: readonly DriftDashboardRow[] = rows;
  if (opts.pages) {
    const named: DriftDashboardRow[] = [];
    for (const slug of new Set(opts.pages)) {
      const row = bySlug.get(slug);
      if (row) named.push(row);
      else skipped.push({ slug, reason: { kind: "not-found" } });
    }
    pool = named;
  }
  const eligible: SweepCandidate[] = [];
  for (const row of pool) {
    if (refreshable(row)) {
      eligible.push({
        slug: row.slug,
        staleRatio: row.verdict.staleRatio,
        lagCommits: row.verdict.lag.kind === "known" ? row.verdict.lag.commits : null,
      });
    } else if (opts.pages) {
      skipped.push({
        slug: row.slug,
        reason: {
          kind: "recommends",
          action: row.verdict.recommended,
          headline: row.verdict.headline,
        },
      });
    }
  }
  eligible.sort(byNeed);
  const cap = opts.maxPages ?? eligible.length;
  return { selected: eligible.slice(0, cap), skipped, deferred: eligible.slice(cap) };
}

/**
 * The verdict's own recommendation, with its two blocking conditions checked
 * again: a remedy or a wrong repository already makes `recommended` null, so
 * these only keep a future verdict branch from reaching a refresh silently.
 */
function refreshable(row: DriftDashboardRow): boolean {
  const { verdict } = row;
  return verdict.recommended === "refresh" && verdict.remedy === null && !verdict.wrongRepository;
}

/**
 * Most drifted first, then most Lag, then slug: a capped run refreshes the
 * Pages furthest behind before the ones nearly current. Unknown Lag sorts
 * after any known Lag, never read as zero.
 */
function byNeed(a: SweepCandidate, b: SweepCandidate): number {
  if (a.staleRatio !== b.staleRatio) return b.staleRatio - a.staleRatio;
  const lagA = a.lagCommits ?? -1;
  const lagB = b.lagCommits ?? -1;
  if (lagA !== lagB) return lagB - lagA;
  return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
}
