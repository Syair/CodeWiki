/**
 * The wiki-wide freshness summary (ADR-0041, amended 2026-09-23).
 *
 * What is worth pinning is what keeps the headline honest: Pages that cite
 * nothing never flatter a figure, Unknown Lag is never folded in as 0, the
 * distribution is percentiles rather than sums, and every Lag figure keeps a
 * span. The origin comparison is worded, too, because "commits behind" is on
 * Lag's _Avoid_ list and "as of last fetch" is what stops a stale tracking
 * ref from reading as a guarantee.
 */
import { describe, expect, it } from "vitest";
import type { RefStatus } from "@/lib/drift/classify";
import type { RepairAction } from "./freshness-verdict";
import type { PageLag } from "./lag";
import { driftDashboardPages } from "./drift-payload";
import { DEFAULT_FRESHNESS_THRESHOLDS } from "./policy";
import {
  abbreviateTip,
  describeOriginComparison,
  summarizeWikiFreshness,
  type FreshnessSummaryRow,
} from "./freshness-summary";

const DAY = 24 * 60 * 60 * 1000;
const TIP_AT = Date.UTC(2026, 8, 20);

function known(commits: number, opts: { spanDays?: number; anchoredDaysAgo?: number } = {}): PageLag {
  return {
    kind: "known",
    commits,
    spanMs: (opts.spanDays ?? 0) * DAY,
    anchoredAt: TIP_AT - (opts.anchoredDaysAgo ?? 1) * DAY,
  };
}

const unknownLag: PageLag = { kind: "unknown", reason: "Anchor is off trunk." };

function row(
  lag: PageLag,
  opts: {
    citations?: number | null;
    drift?: RefStatus;
    recommended?: RepairAction | null;
    generated?: string;
    verified?: string | null;
  } = {},
): FreshnessSummaryRow {
  return {
    // Not `??`: a null count (an unreadable Page) must survive as null.
    citations: opts.citations === undefined ? 3 : opts.citations,
    generated_at_sha: opts.generated ?? "aaaa111",
    verified_at_sha: opts.verified ?? null,
    verdict: {
      drift: opts.drift ?? "fresh",
      lag,
      recommended: opts.recommended ?? null,
    },
  };
}

describe("who is counted", () => {
  it("leaves Pages that cite nothing out of every figure, and says how many", () => {
    const summary = summarizeWikiFreshness(
      [
        row(known(4), { drift: "stale", recommended: "refresh" }),
        // A Category projects Lag 0 trivially; counting it would read as caught up.
        row(known(0), { citations: 0 }),
        row(known(0), { citations: 0 }),
        // Even an off-trunk zero-citation Page, whose verdict asks for
        // revalidation, is not "needing attention" in a citing-Page figure.
        row(unknownLag, { citations: 0, recommended: "revalidate" }),
      ],
      { tipAt: TIP_AT },
    );

    expect(summary.citingPages).toBe(1);
    expect(summary.citingNothing).toBe(3);
    expect(summary.needAttention).toBe(1);
    expect(summary.byAction.revalidate).toBe(0);
    expect(summary.lag).toMatchObject({ known: 1, unknown: 0, p50: 4, p90: 4 });
  });

  it("counts a Page as needing attention exactly when its verdict recommends an action", () => {
    const summary = summarizeWikiFreshness(
      [
        row(known(2), { drift: "stale", recommended: "refresh" }),
        row(known(30), { drift: "stale", recommended: "regenerate" }),
        row(known(1), { drift: "broken", recommended: "investigate" }),
        row(known(0), { drift: "broken", recommended: "investigate" }),
        row(unknownLag, { drift: "fresh", recommended: "revalidate" }),
        row(known(0)),
        row(known(3)),
      ],
      { tipAt: TIP_AT },
    );

    expect(summary.citingPages).toBe(7);
    expect(summary.needAttention).toBe(5);
    expect(summary.byAction).toEqual({
      refresh: 1,
      regenerate: 1,
      revalidate: 1,
      investigate: 2,
    });
    // By drift state within the attention set: a Fresh Page whose anchor is
    // off trunk still needs a Revalidation, and is counted as fresh.
    expect(summary.byDrift).toEqual({ fresh: 1, stale: 2, broken: 2, unknown: 0 });
  });

  it("keeps a Page the sweep could not read in every figure, and counts it apart", () => {
    const summary = summarizeWikiFreshness(
      [
        {
          citations: null,
          generated_at_sha: null,
          verdict: {
            drift: "unknown",
            lag: { kind: "unknown", reason: "This Page carries no Freshness anchor." },
            recommended: "regenerate",
          },
        },
        row(known(0), { citations: 0 }),
      ],
      { tipAt: TIP_AT },
    );

    // An unknown citation count is not zero: the Page is not "citing nothing".
    expect(summary).toMatchObject({
      citingPages: 1,
      citingNothing: 1,
      unreadable: 1,
      needAttention: 1,
    });
    expect(summary.byDrift.unknown).toBe(1);
    expect(summary.byAction.regenerate).toBe(1);
    expect(summary.lag).toMatchObject({ known: 0, unknown: 1 });
  });

  it("lands a degraded sweep row, projected as the dashboard does, in attention", () => {
    // What check.ts returns for a Page whose frontmatter does not parse or
    // whose check threw, through the dashboard's own projection and verdict.
    const rows = driftDashboardPages(
      [
        {
          id: null,
          slug: "malformed",
          title: "malformed",
          type: null,
          generated_at_sha: null,
          verified_at_sha: null,
          state: "unknown",
          refs: [],
          unreadable: true,
        },
      ],
      {
        lag: new Map([["malformed", { kind: "unknown", reason: "No anchor." }]]),
        thresholds: DEFAULT_FRESHNESS_THRESHOLDS,
      },
    );
    const summary = summarizeWikiFreshness(rows, { tipAt: TIP_AT });

    expect(summary).toMatchObject({ citingPages: 1, citingNothing: 0, unreadable: 1 });
    expect(summary.needAttention).toBe(1);
    expect(summary.lag.unknown).toBe(1);
  });
});

describe("the Lag distribution", () => {
  it("counts Unknown apart and never folds it in as 0", () => {
    const summary = summarizeWikiFreshness(
      [row(known(8)), row(known(10)), row(unknownLag), row(unknownLag), row(unknownLag)],
      { tipAt: TIP_AT },
    );

    // Were the three Unknowns zeros, the median would be 0.
    expect(summary.lag).toMatchObject({ known: 2, unknown: 3, p50: 8, p90: 10 });
    expect(summary.lag.max?.commits).toBe(10);
  });

  it("reports nearest-rank percentiles, each a Lag some Page actually has", () => {
    // 1..10: p50 is the 5th value, p90 the 9th, never an interpolated 5.5.
    const summary = summarizeWikiFreshness(
      [7, 3, 10, 1, 5, 9, 2, 8, 4, 6].map((commits) => row(known(commits))),
      { tipAt: TIP_AT },
    );

    expect(summary.lag.p50).toBe(5);
    expect(summary.lag.p90).toBe(9);
    expect(summary.lag.max?.commits).toBe(10);
  });

  it("is not moved by one broad commit the way a sum would be", () => {
    // Twenty quiet Pages and one that a sweeping refactor touched: the sum
    // would be dominated by the outlier; the percentiles are not.
    const quiet = Array.from({ length: 20 }, () => row(known(2)));
    const summary = summarizeWikiFreshness([...quiet, row(known(190))], { tipAt: TIP_AT });

    expect(summary.lag.p50).toBe(2);
    expect(summary.lag.p90).toBe(2);
    expect(summary.lag.max?.commits).toBe(190);
    expect(Object.keys(summary.lag)).not.toContain("sum");
  });

  it("keeps the maximum's own span, so the headline Lag is never bare", () => {
    const summary = summarizeWikiFreshness(
      [
        row(known(23, { spanDays: 10 })),
        row(known(23, { spanDays: 35 })),
        row(known(4, { spanDays: 60 })),
      ],
      { tipAt: TIP_AT },
    );

    // Ties keep the longer span: the figure never understates how long the
    // worst churn has been accumulating.
    expect(summary.lag.max).toEqual({ commits: 23, spanMs: 35 * DAY });
  });
});

describe("the oldest Freshness anchor", () => {
  it("names the oldest anchor, its age at the trunk tip, and how many Pages share it", () => {
    const summary = summarizeWikiFreshness(
      [
        row(known(9, { anchoredDaysAgo: 69 }), { generated: "b217ab3" }),
        // The same commit, stored at a different abbreviation.
        row(known(3, { anchoredDaysAgo: 69 }), { generated: "b217ab3c9d" }),
        row(known(1, { anchoredDaysAgo: 32 }), { generated: "8c2f17f" }),
      ],
      { tipAt: TIP_AT },
    );

    expect(summary.oldestAnchor).toEqual({ sha: "b217ab3", ageMs: 69 * DAY, pages: 2 });
  });

  it("uses the Revalidation stamp, since that is the anchor Lag counts from", () => {
    const summary = summarizeWikiFreshness(
      [
        // Generated long ago but revalidated recently: its anchor is recent.
        row(known(0, { anchoredDaysAgo: 2 }), { generated: "01d0000", verified: "fe5e000" }),
        row(known(2, { anchoredDaysAgo: 10 }), { generated: "1234abc" }),
      ],
      { tipAt: TIP_AT },
    );

    expect(summary.oldestAnchor?.sha).toBe("1234abc");
    expect(summary.oldestAnchor?.ageMs).toBe(10 * DAY);
  });

  it("ignores Unknown-Lag Pages, whose anchors hold no position on the trunk", () => {
    const summary = summarizeWikiFreshness(
      [row(unknownLag, { generated: "deadbee" }), row(known(1, { anchoredDaysAgo: 5 }))],
      { tipAt: TIP_AT },
    );

    expect(summary.oldestAnchor?.sha).toBe("aaaa111");
  });

  it("leaves the age out rather than guess it when the tip time is unknown", () => {
    const summary = summarizeWikiFreshness([row(known(1, { anchoredDaysAgo: 5 }))], {
      tipAt: null,
    });

    expect(summary.oldestAnchor).toMatchObject({ sha: "aaaa111", ageMs: null, pages: 1 });
  });
});

describe("degenerate wikis", () => {
  it("summarizes an empty wiki as nothing to measure, not as all-clear", () => {
    const summary = summarizeWikiFreshness([], { tipAt: TIP_AT });

    expect(summary).toEqual({
      citingPages: 0,
      citingNothing: 0,
      unreadable: 0,
      needAttention: 0,
      byAction: { refresh: 0, regenerate: 0, revalidate: 0, investigate: 0 },
      byDrift: { fresh: 0, stale: 0, broken: 0, unknown: 0 },
      lag: { known: 0, unknown: 0, p50: null, p90: null, max: null },
      oldestAnchor: null,
    });
  });

  it("claims no Lag figure for a wiki whose Pages all cite nothing", () => {
    const summary = summarizeWikiFreshness(
      [row(known(0), { citations: 0 }), row(known(0), { citations: 0 })],
      { tipAt: TIP_AT },
    );

    expect(summary.citingPages).toBe(0);
    expect(summary.citingNothing).toBe(2);
    expect(summary.lag).toEqual({ known: 0, unknown: 0, p50: null, p90: null, max: null });
    expect(summary.oldestAnchor).toBeNull();
  });

  it("claims no Lag figure when every citing Page's Lag is Unknown", () => {
    const summary = summarizeWikiFreshness([row(unknownLag), row(unknownLag)], {
      tipAt: TIP_AT,
    });

    expect(summary.lag).toEqual({ known: 0, unknown: 2, p50: null, p90: null, max: null });
  });
});

describe("the origin comparison, in words", () => {
  const cases = [
    [{ originOnly: 3, localOnly: 0 }, "local main is 3 first-parent commits older than origin/main (as of last fetch)"],
    [{ originOnly: 0, localOnly: 1 }, "local main is 1 first-parent commit newer than origin/main (as of last fetch)"],
    [{ originOnly: 0, localOnly: 0 }, "local main matches origin/main (as of last fetch)"],
    [
      { originOnly: 3, localOnly: 2 },
      "local main and origin/main have diverged: 2 first-parent commits only on local main, " +
        "3 only on origin/main (as of last fetch)",
    ],
  ] as const;

  for (const [counts, expected] of cases) {
    it(`reads ${JSON.stringify(counts)} without the avoided "commits behind"`, () => {
      const text = describeOriginComparison("main", { remoteRef: "origin/main", ...counts });

      expect(text).toBe(expected);
      expect(text).not.toMatch(/behind/);
    });
  }
});

describe("abbreviating the trunk tip", () => {
  const tip = "786f4bb1c2d3".padEnd(40, "0");

  it("follows HEAD's abbreviation when git grew it past 7 characters", () => {
    expect(abbreviateTip(tip, "786f4bb1c")).toBe("786f4bb1c");
  });

  it("never abbreviates below 7, with or without a HEAD", () => {
    expect(abbreviateTip(tip, "786f")).toBe("786f4bb");
    expect(abbreviateTip(tip, null)).toBe("786f4bb");
  });
});
