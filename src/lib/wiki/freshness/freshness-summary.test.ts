/**
 * The wiki-wide freshness summary (ADR-0041, amended 2026-09-23).
 *
 * What is worth pinning is what keeps the headline honest: Pages that cite
 * nothing never flatter a figure, Unknown Lag is never folded in as 0, the
 * distribution is percentiles rather than sums, and every Lag figure keeps a
 * span, and Area Pages never skew the content figures. The Tracking-ref
 * comparison is worded, too, because "commits behind" is on Lag's _Avoid_ list
 * and the fetch time is what stops a stale tracking ref from reading as a
 * guarantee.
 */
import { describe, expect, it } from "vitest";
import type { RefStatus } from "@/lib/drift/classify";
import type { RepairAction } from "./freshness-verdict";
import { lagUnknown, type PageLag } from "./lag";
import type { Role } from "@/lib/wiki/page/schema";
import { driftDashboardPages } from "./drift-payload";
import { UNPLACED, type CheckoutRemedy } from "@/lib/wiki/placement/placement-summary";
import { DEFAULT_FRESHNESS_THRESHOLDS } from "@/lib/wiki/placement/policy";
import {
  describeTrackingComparison,
  sameCommit,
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

const unknownLag: PageLag = { kind: "unknown", cause: "off-line", reason: "Anchor is off trunk." };

function row(
  lag: PageLag,
  opts: {
    citations?: number | null;
    drift?: RefStatus;
    recommended?: RepairAction | null;
    remedy?: CheckoutRemedy | null;
    wrongRepository?: boolean;
    generated?: string;
    verified?: string | null;
    role?: Role | null;
  } = {},
): FreshnessSummaryRow {
  return {
    // Not `??`: a null count (an unreadable Page) must survive as null.
    citations: opts.citations === undefined ? 3 : opts.citations,
    role: opts.role === undefined ? "content" : opts.role,
    generated_at_sha: opts.generated ?? "aaaa111",
    verified_at_sha: opts.verified ?? null,
    verdict: {
      drift: opts.drift ?? "fresh",
      lag,
      recommended: opts.recommended ?? null,
      remedy: opts.remedy ?? null,
      wrongRepository: opts.wrongRepository ?? false,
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
            lag: { kind: "unknown", cause: "no-anchor", reason: "This Page carries no Freshness anchor." },
            recommended: "regenerate",
            remedy: null,
            wrongRepository: false,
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
          role: null,
          generated_at_sha: null,
          verified_at_sha: null,
          state: "unknown",
          refs: [],
          placement: UNPLACED,
          unreadable: true,
        },
      ],
      {
        lag: new Map<string, PageLag>([["malformed", { kind: "unknown", cause: "no-anchor", reason: "No anchor." }]]),
        thresholds: DEFAULT_FRESHNESS_THRESHOLDS,
      },
    );
    const summary = summarizeWikiFreshness(rows, { tipAt: TIP_AT });

    expect(summary).toMatchObject({ citingPages: 1, citingNothing: 0, unreadable: 1 });
    expect(summary.needAttention).toBe(1);
    expect(summary.lag.unknown).toBe(1);
  });
});

describe("Pages under a Checkout remedy (ADR-0059)", () => {
  it("counts them apart by remedy, joining attention only when Broken", () => {
    const summary = summarizeWikiFreshness(
      [
        // This checkout cannot judge these: no recommendation, so no attention.
        row(known(3), { drift: "unknown", remedy: "pull" }),
        row(known(0), { drift: "stale", remedy: "pull" }),
        row(lagUnknown("fetch-full-history", { anchor: "abc1234" }), { remedy: "fetch-full-history" }),
        // Missing evidence in a wiki repository: a human's to confirm, never
        // an attention figure an Agent could act on.
        row(lagUnknown("fetch-first", { anchor: "abc1234", trunk: "main" }), {
          remedy: "fetch-then-confirm",
        }),
        // Broken stays loud under a remedy: it still asks for investigation.
        row(known(1), { drift: "broken", recommended: "investigate", remedy: "pull" }),
        row(known(2), { drift: "stale", recommended: "refresh" }),
        // A remedy Page citing nothing is left out like any other.
        row(known(0), { citations: 0, remedy: "pull" }),
      ],
      { tipAt: TIP_AT },
    );

    expect(summary.byRemedy).toEqual({ pull: 3, "fetch-full-history": 1, "fetch-then-confirm": 1 });
    expect(summary.needAttention).toBe(2);
    expect(summary.byAction).toEqual({ refresh: 1, regenerate: 0, revalidate: 0, investigate: 1 });
    expect(summary.byDrift).toEqual({ fresh: 0, stale: 1, broken: 1, unknown: 0 });
    expect(summary.lag.unknownByCause).toEqual({ "fetch-full-history": 1, "fetch-first": 1 });
    expect(summary.areas.byRemedy).toEqual({ pull: 0, "fetch-full-history": 0, "fetch-then-confirm": 0 });
  });

  it("counts the Pages of a clone that failed the code.root check apart, even Broken ones", () => {
    // Projected from the dashboard's own rows, so the verdict decides: under
    // a failed code.root check it recommends nothing, Broken included.
    const wrong = {
      trunk: "main",
      newer: [],
      shallow: [],
      missing: [],
      incomplete: true,
      codeRootUnverifiable: false,
      wrongRepository: true,
    };
    const detail = (slug: string, state: "broken" | "stale") => ({
      id: `pg_${slug}`,
      slug,
      title: slug,
      type: "module",
      role: "content" as const,
      generated_at_sha: "abc1234",
      verified_at_sha: null,
      state,
      refs: [{ ref: { kind: "file" as const, path: "src/a.ts" }, status: state, reason: "Moved." }],
      placement: wrong,
    });
    const lag = lagUnknown("wrong-repository", { identityError: "CODEWIKI_TARGET points elsewhere." });
    const rows = driftDashboardPages([detail("gone", "broken"), detail("moved", "stale")], {
      lag: new Map([
        ["gone", lag],
        ["moved", lag],
      ]),
      thresholds: DEFAULT_FRESHNESS_THRESHOLDS,
    });
    const summary = summarizeWikiFreshness(rows, { tipAt: TIP_AT });

    expect(summary).toMatchObject({
      citingPages: 2,
      needAttention: 0,
      wrongRepository: 2,
      byRemedy: { pull: 0, "fetch-full-history": 0, "fetch-then-confirm": 0 },
      byDrift: { fresh: 0, stale: 0, broken: 0, unknown: 0 },
      lag: { unknownByCause: { "wrong-repository": 2 } },
    });
    const elsewhere = summarizeWikiFreshness([row(known(1), { drift: "stale", recommended: "refresh" })], {
      tipAt: TIP_AT,
    });
    expect(elsewhere.wrongRepository).toBe(0);
  });

  it("counts an Area's remedy with the Areas", () => {
    const summary = summarizeWikiFreshness(
      [row(known(0), { role: "area", drift: "unknown", remedy: "fetch-full-history" })],
      { tipAt: TIP_AT },
    );

    expect(summary.byRemedy).toEqual({ pull: 0, "fetch-full-history": 0, "fetch-then-confirm": 0 });
    expect(summary.areas.byRemedy).toEqual({ pull: 0, "fetch-full-history": 1, "fetch-then-confirm": 0 });
  });

  it("carries each row's remedy from the dashboard's own projection", () => {
    const rows = driftDashboardPages(
      [
        {
          id: "pg_1",
          slug: "ahead",
          title: "Ahead",
          type: "module",
          role: "content",
          generated_at_sha: "abc1234",
          verified_at_sha: null,
          state: "unknown",
          refs: [
            {
              ref: { kind: "file", path: "src/a.ts" },
              status: "unknown",
              reason: "Not compared.",
              notCompared: { cause: "checkout-behind", value: "evidence", commit: "abc1234" },
            },
          ],
          placement: { trunk: "main", newer: ["abc1234"], shallow: [], missing: [], incomplete: false, codeRootUnverifiable: false, wrongRepository: false },
        },
      ],
      { lag: new Map([["ahead", known(0)]]), thresholds: DEFAULT_FRESHNESS_THRESHOLDS },
    );
    const summary = summarizeWikiFreshness(rows, { tipAt: TIP_AT });

    expect(summary).toMatchObject({ needAttention: 0, byRemedy: { pull: 1, "fetch-full-history": 0 } });
    expect(summary.byDrift.broken).toBe(0);
  });
});

describe("the Lag distribution", () => {
  it("splits Unknown by cause, naming only the causes some Page reads", () => {
    const summary = summarizeWikiFreshness(
      [
        row(known(4)),
        row(unknownLag),
        row(unknownLag),
        row(lagUnknown("no-trunk", { configError: null })),
        row(lagUnknown("fetch-full-history", { anchor: "abc1234" }), { remedy: "fetch-full-history" }),
      ],
      { tipAt: TIP_AT },
    );

    expect(summary.lag.unknown).toBe(4);
    expect(summary.lag.unknownByCause).toEqual({ "off-line": 2, "no-trunk": 1, "fetch-full-history": 1 });
  });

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

describe("Area Pages, measured apart (ADR-0048)", () => {
  it("keeps an Area's loose, heavy Lag out of the content percentiles and maximum", () => {
    // Ten quiet content Pages and two Areas that every commit under their
    // subsystem touched. Pooled, the Areas would own the max and move p90.
    const content = [1, 2, 2, 3, 3, 3, 4, 4, 5, 6].map((commits) => row(known(commits)));
    const areas = [
      row(known(140, { spanDays: 35, anchoredDaysAgo: 90 }), { role: "area", generated: "0a0a0a0" }),
      row(known(90), { role: "area" }),
    ];
    const summary = summarizeWikiFreshness([...content, ...areas], { tipAt: TIP_AT });

    expect(summary.citingPages).toBe(10);
    expect(summary.lag).toMatchObject({ known: 10, p50: 3, p90: 5, max: { commits: 6 } });
    // The oldest anchor describes the same population the percentiles do.
    expect(summary.oldestAnchor?.sha).toBe("aaaa111");

    expect(summary.areas.citingPages).toBe(2);
    expect(summary.areas.lag).toMatchObject({
      known: 2,
      max: { commits: 140, spanMs: 35 * DAY },
    });
    expect(summary.areas.oldestAnchor).toMatchObject({ sha: "0a0a0a0", ageMs: 90 * DAY });
  });

  it("splits attention by Role, each with its own actions and Drift states", () => {
    const summary = summarizeWikiFreshness(
      [
        row(known(2), { drift: "stale", recommended: "refresh" }),
        row(known(0)),
        // An Area rolls up coarsely, so its edited citations read fresh; the
        // Lag escalation is what asks for a regeneration.
        row(known(60), { role: "area", drift: "fresh", recommended: "regenerate" }),
        row(known(1), { role: "area", drift: "broken", recommended: "investigate" }),
        row(known(0), { role: "area" }),
      ],
      { tipAt: TIP_AT },
    );

    expect(summary).toMatchObject({
      citingPages: 2,
      needAttention: 1,
      byAction: { refresh: 1, regenerate: 0, revalidate: 0, investigate: 0 },
      byDrift: { fresh: 0, stale: 1, broken: 0, unknown: 0 },
    });
    expect(summary.areas).toMatchObject({
      citingPages: 3,
      needAttention: 2,
      byAction: { refresh: 0, regenerate: 1, revalidate: 0, investigate: 1 },
      byDrift: { fresh: 1, stale: 0, broken: 1, unknown: 0 },
    });
  });

  it("counts an Area citing nothing as left out, like any other Page", () => {
    const summary = summarizeWikiFreshness(
      [row(known(0), { role: "area", citations: 0 }), row(known(0), { role: "category", citations: 0 })],
      { tipAt: TIP_AT },
    );

    expect(summary.citingNothing).toBe(2);
    expect(summary.areas.citingPages).toBe(0);
    expect(summary.citingPages).toBe(0);
  });

  it("keeps an unreadable Page, whose Role is unknown, with the content Pages", () => {
    const summary = summarizeWikiFreshness(
      [row(unknownLag, { citations: null, role: null, drift: "unknown", recommended: "regenerate" })],
      { tipAt: TIP_AT },
    );

    expect(summary).toMatchObject({ citingPages: 1, unreadable: 1, needAttention: 1 });
    expect(summary.areas.citingPages).toBe(0);
  });

  it("reads the Role the sweep resolved, through the dashboard's own projection", () => {
    const rows = driftDashboardPages(
      [
        {
          id: "AREA",
          slug: "drift-area",
          title: "Drift",
          type: "overview",
          role: "area",
          generated_at_sha: "aaaa111",
          verified_at_sha: null,
          state: "fresh",
          refs: [{ ref: { kind: "file", path: "src/a.ts" }, status: "fresh", reason: "unchanged" }],
          placement: { trunk: "main", newer: [], shallow: [], missing: [], incomplete: false, codeRootUnverifiable: false, wrongRepository: false },
        },
      ],
      {
        lag: new Map([["drift-area", known(80, { spanDays: 20 })]]),
        thresholds: DEFAULT_FRESHNESS_THRESHOLDS,
      },
    );
    const summary = summarizeWikiFreshness(rows, { tipAt: TIP_AT });

    expect(summary.citingPages).toBe(0);
    expect(summary.areas).toMatchObject({
      citingPages: 1,
      needAttention: 1,
      byAction: { regenerate: 1 },
      lag: { max: { commits: 80 } },
    });
  });
});

describe("degenerate wikis", () => {
  it("summarizes an empty wiki as nothing to measure, not as all-clear", () => {
    const summary = summarizeWikiFreshness([], { tipAt: TIP_AT });

    const nothing = {
      citingPages: 0,
      unreadable: 0,
      needAttention: 0,
      byAction: { refresh: 0, regenerate: 0, revalidate: 0, investigate: 0 },
      byDrift: { fresh: 0, stale: 0, broken: 0, unknown: 0 },
      byRemedy: { pull: 0, "fetch-full-history": 0, "fetch-then-confirm": 0 },
      wrongRepository: 0,
      lag: { known: 0, unknown: 0, unknownByCause: {}, p50: null, p90: null, max: null },
      oldestAnchor: null,
    };
    expect(summary).toEqual({ ...nothing, citingNothing: 0, areas: nothing });
  });

  it("claims no Lag figure for a wiki whose Pages all cite nothing", () => {
    const summary = summarizeWikiFreshness(
      [row(known(0), { citations: 0 }), row(known(0), { citations: 0 })],
      { tipAt: TIP_AT },
    );

    expect(summary.citingPages).toBe(0);
    expect(summary.citingNothing).toBe(2);
    expect(summary.lag).toEqual({ known: 0, unknown: 0, unknownByCause: {}, p50: null, p90: null, max: null });
    expect(summary.oldestAnchor).toBeNull();
  });

  it("claims no Lag figure when every citing Page's Lag is Unknown", () => {
    const summary = summarizeWikiFreshness([row(unknownLag), row(unknownLag)], {
      tipAt: TIP_AT,
    });

    expect(summary.lag).toEqual({
      known: 0,
      unknown: 2,
      unknownByCause: { "off-line": 2 },
      p50: null,
      p90: null,
      max: null,
    });
  });
});

describe("the Tracking-ref comparison, in words", () => {
  const FETCHED = Date.UTC(2026, 8, 20, 9, 0, 0);
  const HOUR = 60 * 60 * 1000;
  const cases = [
    [{ trackingOnly: 3, localOnly: 0 }, "local main is 3 first-parent commits older than upstream/main"],
    [{ trackingOnly: 0, localOnly: 1 }, "local main is 1 first-parent commit newer than upstream/main"],
    [{ trackingOnly: 0, localOnly: 0 }, "local main matches upstream/main"],
    [
      { trackingOnly: 3, localOnly: 2 },
      "local main and upstream/main have diverged: 2 first-parent commits only on local main, " +
        "3 only on upstream/main",
    ],
  ] as const;

  for (const [counts, expected] of cases) {
    it(`reads ${JSON.stringify(counts)} under the ref it read, without "commits behind"`, () => {
      const text = describeTrackingComparison(
        "main",
        { trackingRef: "upstream/main", fetchedAt: FETCHED, ...counts },
        FETCHED + 3 * HOUR,
      );

      expect(text).toBe(`${expected} (as of fetch 3 hours ago)`);
      expect(text).not.toMatch(/behind|origin/);
    });
  }

  it("says how long ago the clone fetched, from minutes to weeks", () => {
    const at = (elapsedMs: number) =>
      describeTrackingComparison(
        "main",
        { trackingRef: "origin/main", trackingOnly: 0, localOnly: 0, fetchedAt: FETCHED },
        FETCHED + elapsedMs,
      );

    expect(at(20_000)).toBe("local main matches origin/main (as of fetch under a minute ago)");
    expect(at(60_000)).toMatch(/\(as of fetch 1 minute ago\)$/);
    expect(at(HOUR)).toMatch(/\(as of fetch 1 hour ago\)$/);
    expect(at(47 * HOUR)).toMatch(/\(as of fetch 47 hours ago\)$/);
    expect(at(21 * 24 * HOUR)).toMatch(/\(as of fetch 3 weeks ago\)$/);
    // A fetch stamped after the measurement (clock skew) is not a negative age.
    expect(at(-5 * HOUR)).toMatch(/\(as of fetch under a minute ago\)$/);
  });

  it("falls back to 'as of last fetch' when no fetch time is on record", () => {
    expect(
      describeTrackingComparison(
        "main",
        { trackingRef: "origin/main", trackingOnly: 0, localOnly: 0, fetchedAt: null },
        FETCHED,
      ),
    ).toBe("local main matches origin/main (as of last fetch)");
  });
});

describe("one commit, stored or printed at any length", () => {
  const full = "784ade4a1b2c3d4e5f60718293a4b5c6d7e8f901";

  it("names one commit however each side abbreviates it", () => {
    // The drift dashboard prints HEAD at 12 characters; Pages store 7.
    expect(sameCommit(full.slice(0, 12), full.slice(0, 7))).toBe(true);
    expect(sameCommit(full.slice(0, 7), full)).toBe(true);
    expect(sameCommit(` ${full.slice(0, 9).toUpperCase()}`, full)).toBe(true);
  });

  it("tells two commits apart, and never matches an empty value", () => {
    expect(sameCommit("784ade4", "784ade5")).toBe(false);
    expect(sameCommit("", full)).toBe(false);
    expect(sameCommit(full, " ")).toBe(false);
  });
});
