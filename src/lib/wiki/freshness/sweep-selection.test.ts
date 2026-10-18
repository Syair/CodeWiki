import { describe, expect, it } from "vitest";
import type { DriftDashboardRow } from "./drift-payload";
import type { FreshnessVerdict } from "./freshness-verdict";
import { selectSweep } from "./sweep-selection";

/** As much of a dashboard row as selection reads. */
function row(
  slug: string,
  verdict: Partial<FreshnessVerdict> & { recommended: FreshnessVerdict["recommended"] },
  lagCommits: number | null = 1,
): DriftDashboardRow {
  return {
    slug,
    verdict: {
      staleRatio: 0.2,
      remedy: null,
      wrongRepository: false,
      headline: `${slug} headline`,
      lag:
        lagCommits === null
          ? { kind: "unknown", cause: "no-anchor", reason: "No anchor." }
          : { kind: "known", commits: lagCommits, spanMs: 0, anchoredAt: null },
      ...verdict,
    },
  } as DriftDashboardRow;
}

describe("selectSweep", () => {
  const rows = [
    row("refresh-small", { recommended: "refresh", staleRatio: 0.1 }, 9),
    row("refresh-big", { recommended: "refresh", staleRatio: 0.4 }, 2),
    row("regenerate", { recommended: "regenerate", staleRatio: 0.9 }, 80),
    row("revalidate", { recommended: "revalidate" }),
    row("investigate", { recommended: "investigate" }),
    row("fresh", { recommended: null }),
    row("pull", { recommended: null, remedy: "pull" }),
  ];

  it("selects exactly the Pages whose verdict recommends refresh, most drifted first", () => {
    const { selected, skipped, deferred } = selectSweep(rows);
    expect(selected.map((page) => page.slug)).toEqual(["refresh-big", "refresh-small"]);
    expect(skipped).toEqual([]);
    expect(deferred).toEqual([]);
  });

  it("orders equal drift by Lag, Unknown Lag last, then by slug", () => {
    const { selected } = selectSweep([
      row("b-unknown", { recommended: "refresh" }, null),
      row("a-low", { recommended: "refresh" }, 1),
      row("c-high", { recommended: "refresh" }, 7),
      row("d-low", { recommended: "refresh" }, 1),
    ]);
    expect(selected.map((page) => page.slug)).toEqual(["c-high", "a-low", "d-low", "b-unknown"]);
  });

  it("defers the Pages past maxPages instead of dropping them from the record", () => {
    const { selected, deferred } = selectSweep(rows, { maxPages: 1 });
    expect(selected.map((page) => page.slug)).toEqual(["refresh-big"]);
    expect(deferred.map((page) => page.slug)).toEqual(["refresh-small"]);
  });

  it("refreshes a named Page only on its verdict's say-so, and says why not otherwise", () => {
    const { selected, skipped } = selectSweep(rows, {
      pages: ["refresh-small", "regenerate", "pull", "missing", "refresh-small"],
    });
    expect(selected.map((page) => page.slug)).toEqual(["refresh-small"]);
    expect(skipped).toEqual([
      { slug: "missing", reason: { kind: "not-found" } },
      {
        slug: "regenerate",
        reason: { kind: "recommends", action: "regenerate", headline: "regenerate headline" },
      },
      { slug: "pull", reason: { kind: "recommends", action: null, headline: "pull headline" } },
    ]);
  });

  it("never selects a Page held by a remedy or read in another repository, even if a verdict recommended refresh", () => {
    const { selected } = selectSweep([
      row("held", { recommended: "refresh", remedy: "fetch-then-confirm" }),
      row("elsewhere", { recommended: "refresh", wrongRepository: true }),
    ]);
    expect(selected).toEqual([]);
  });
});
