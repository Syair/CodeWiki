/**
 * The drift dashboard's rows, narrowed to what it actually renders.
 *
 * A sweep row carries every Reference of every page, each with its captured
 * `body_hash`/`signature_hash` — 64-hex strings the dashboard never displays,
 * on citations it never lists (only non-fresh references appear, behind an
 * expander). On a mostly-fresh wiki those dominate an RSC payload that is
 * serialized, transferred, and parsed on every dashboard load.
 *
 * The roll-up runs over the *full* reference set inside the sweep, so
 * narrowing here cannot move a page's reported state; the counts the UI shows
 * come from the surviving non-fresh refs, exactly as they did before.
 *
 * Projects into fresh objects rather than editing in place: these rows come
 * from the shared sweep cache, which every consumer treats as immutable.
 */

import type { PageDriftDetail } from "@/lib/drift/check";
import type { Reference } from "@/lib/wiki/page/schema";
import { lagUnknown, type PageLag } from "./lag";
import type { FreshnessThresholds } from "@/lib/wiki/runtime/policy";
import { freshnessVerdict, type FreshnessVerdict } from "./freshness-verdict";
import { UNPLACED } from "@/lib/wiki/citations/placement-summary";

/** Just the fields `refLabel` renders — drift evidence is not display data. */
function displayRef(ref: Reference): Reference {
  if (ref.kind === "symbol") {
    return { kind: "symbol", path: ref.path, symbol: ref.symbol };
  }
  if (ref.kind === "lines") {
    return { kind: "lines", path: ref.path, lines: ref.lines };
  }
  return { kind: "file", path: ref.path };
}

/**
 * One dashboard row: the narrowed drift detail plus the shared freshness
 * verdict (COD-177). The verdict is computed *here*, before narrowing, because
 * its stale-Reference ratio is over the whole citation set — a row that had
 * already dropped its fresh References could only compute 100%.
 *
 * Each row's verdict reads the placement the sweep summarized for that Page
 * (ADR-0059), so a Checkout remedy reaches the dashboard exactly as it reaches
 * the reader. A row without one, from a sweep that never placed it, reads
 * {@link UNPLACED}: no remedy, today's verdict.
 *
 * `citations` is the whole Reference count for the same reason: the wiki-wide
 * summary leaves Pages that cite nothing out of every statistic, and after
 * narrowing a fully-fresh Page would be indistinguishable from one of those.
 * It is null when the sweep could not read this Page's citations at all
 * (`unreadable`: frontmatter that does not parse, or a check that threw).
 * That row's empty `refs` is missing evidence, and reading it as 0 would drop
 * a Page that needs a look from every figure as "citing nothing".
 */
export type DriftDashboardRow = PageDriftDetail & {
  verdict: FreshnessVerdict;
  citations: number | null;
};

export function driftDashboardPages(
  pages: readonly PageDriftDetail[],
  freshness: {
    /** Lag by slug (ADR-0041); a missing entry is Unknown, never zero. */
    lag: ReadonlyMap<string, PageLag>;
    thresholds: FreshnessThresholds;
  },
): DriftDashboardRow[] {
  return pages.map((page) => ({
    ...page,
    verdict: freshnessVerdict(
      {
        drift: page.state,
        lag: freshness.lag.get(page.slug) ?? lagUnknown("failed", { basis: null }),
        refs: page.refs,
        placement: page.placement ?? UNPLACED,
      },
      freshness.thresholds,
    ),
    citations: page.unreadable ? null : page.refs.length,
    // A not-compared Reference keeps its cause, so a surface can tell it apart
    // from one Drift compared and could not decide.
    refs: page.refs
      .filter((r) => r.status !== "fresh")
      .map((r) => ({
        status: r.status,
        reason: r.reason,
        ref: displayRef(r.ref),
        ...(r.notCompared ? { notCompared: r.notCompared } : {}),
      })),
  }));
}
