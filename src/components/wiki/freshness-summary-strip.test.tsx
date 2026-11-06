import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type {
  FreshnessFigures,
  TrunkBasisReading,
  WikiFreshnessSummary,
} from "@/lib/wiki/freshness/freshness-summary";
import { lagUnknown } from "@/lib/wiki/freshness/lag";
import { FreshnessSummaryStrip } from "./freshness-summary-strip";

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

/** No Area Page cites anything: the figures of an empty population. */
const noAreas: FreshnessFigures = {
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

/** The dogfood wiki's own numbers when this strip was designed, Areas apart. */
const summary: WikiFreshnessSummary = {
  citingPages: 201,
  citingNothing: 15,
  unreadable: 0,
  needAttention: 147,
  byAction: { refresh: 66, regenerate: 26, revalidate: 0, investigate: 55 },
  byDrift: { fresh: 0, stale: 92, broken: 55, unknown: 0 },
  byRemedy: { pull: 0, "fetch-full-history": 0, "fetch-then-confirm": 0 },
  wrongRepository: 0,
  lag: { known: 201, unknown: 0, unknownByCause: {}, p50: 4, p90: 9, max: { commits: 23, spanMs: 35 * DAY } },
  oldestAnchor: { sha: "b217ab3", ageMs: 69 * DAY, pages: 3 },
  areas: {
    citingPages: 9,
    unreadable: 0,
    needAttention: 3,
    byAction: { refresh: 0, regenerate: 2, revalidate: 0, investigate: 1 },
    byDrift: { fresh: 2, stale: 0, broken: 1, unknown: 0 },
    byRemedy: { pull: 0, "fetch-full-history": 0, "fetch-then-confirm": 0 },
    wrongRepository: 0,
    lag: { known: 9, unknown: 0, unknownByCause: {}, p50: 60, p90: 140, max: { commits: 140, spanMs: 35 * DAY } },
    oldestAnchor: { sha: "0a0a0a0", ageMs: 90 * DAY, pages: 1 },
  },
};

const TIP = "786f4bb".padEnd(40, "0");

/**
 * A clone whose local main is three first-parent commits older than
 * upstream/main: the Trunk basis is the Tracking ref (ADR-0059), so Lag is
 * counted on upstream/main's tip, which local main never held.
 */
const trunk: TrunkBasisReading = {
  trunk: "main",
  ref: "upstream/main",
  label: `upstream/main@${TIP.slice(0, 12)}`,
  tip: TIP,
  tipAt: Date.UTC(2026, 8, 20),
  measuredAt: Date.UTC(2026, 8, 21, 12),
  unpushed: null,
  local: { tip: "1234567".padEnd(40, "0") },
  facts: [],
  identityError: null,
  tracking: {
    trackingRef: "upstream/main",
    trackingOnly: 3,
    localOnly: 0,
    fetchedAt: Date.UTC(2026, 8, 21, 12) - 2 * HOUR,
  },
};

/** A citing wiki whose every Lag is Unknown, so no figure can be claimed. */
const allUnknown: WikiFreshnessSummary = {
  ...summary,
  areas: noAreas,
  citingPages: 2,
  citingNothing: 0,
  needAttention: 2,
  byAction: { refresh: 0, regenerate: 1, revalidate: 1, investigate: 0 },
  byDrift: { fresh: 1, stale: 1, broken: 0, unknown: 0 },
  lag: { known: 0, unknown: 2, unknownByCause: { "off-line": 2 }, p50: null, p90: null, max: null },
  oldestAnchor: null,
};

/** The strip's rows as a screen reader reaches them: term → definition. */
function rows(): Record<string, string> {
  const strip = screen.getByRole("region", { name: "Wiki freshness summary" });
  const terms = within(strip).getAllByRole("term");
  const definitions = within(strip).getAllByRole("definition");
  return Object.fromEntries(
    terms.map((term, index) => [term.textContent, definitions[index]?.textContent]),
  );
}

describe("FreshnessSummaryStrip", () => {
  it("states content attention, its Lag with span, the Areas apart, and the basis Lag was counted on", () => {
    render(<FreshnessSummaryStrip summary={summary} trunk={trunk} />);

    expect(rows()).toEqual({
      Attention:
        "147 of 201 citing content Pages need attention — 55 broken · 92 stale; suggested " +
        "66 refresh · 26 regenerate · 55 investigate. 15 Pages citing nothing are left out.",
      Lag:
        "p50 4 · p90 9 · max 23 commits over 5 weeks · 0 Unknown · oldest anchor " +
        "b217ab3, 2 months before the tip (3 Pages)",
      Areas:
        "3 of 9 citing Area Pages need attention — 1 broken · 2 fresh; suggested " +
        "2 regenerate · 1 investigate. Lag max 140 commits over 5 weeks · 0 Unknown. " +
        "Counted apart from content Pages, because an Area cites its whole subsystem.",
      "Lag counted at":
        "upstream/main@786f4bb00000 · local main is 3 first-parent commits older than " +
        "upstream/main (as of fetch 2 hours ago)",
    });
  });

  it("labels the tip row as where Lag was counted, since Attention is Drift at HEAD", () => {
    render(<FreshnessSummaryStrip summary={summary} trunk={trunk} />);

    const strip = screen.getByRole("region", { name: "Wiki freshness summary" });
    expect(within(strip).getAllByRole("term").map((term) => term.textContent)).toEqual([
      "Attention",
      "Lag",
      "Areas",
      "Lag counted at",
    ]);
  });

  it("names the Tracking ref it compared against, and says so when no fetch is on record", () => {
    render(
      <FreshnessSummaryStrip
        summary={summary}
        trunk={{
          ...trunk,
          ref: "origin/main",
          label: `origin/main@${TIP.slice(0, 12)}`,
          local: { tip: TIP },
          tracking: { trackingRef: "origin/main", trackingOnly: 0, localOnly: 0, fetchedAt: null },
        }}
      />,
    );

    expect(rows()["Lag counted at"]).toBe(
      "origin/main@786f4bb00000 · local main matches origin/main (as of last fetch)",
    );
  });

  it("names the tip by the basis label, not by a stale local trunk", () => {
    // A tracking basis: the tip is origin/main's, and local main is behind it.
    const tip = "abc1234".padEnd(40, "0");
    render(
      <FreshnessSummaryStrip
        summary={summary}
        trunk={{
          ...trunk,
          ref: "origin/main",
          label: `origin/main@${tip.slice(0, 12)}`,
          tip,
          tracking: { trackingRef: "origin/main", trackingOnly: 2, localOnly: 0, fetchedAt: null },
        }}
      />,
    );

    expect(rows()["Lag counted at"]).toBe(
      "origin/main@abc123400000 · local main is 2 first-parent commits older than origin/main " +
        "(as of last fetch)",
    );
  });

  it("carries a local basis's unpushed commits beside its label", () => {
    // Local main is ahead of origin/main: it is the basis, labelled with what
    // no other clone can count Lag on.
    render(
      <FreshnessSummaryStrip
        summary={summary}
        trunk={{
          ...trunk,
          ref: "main",
          label: `main@${TIP.slice(0, 12)}`,
          unpushed: 2,
          local: { tip: TIP },
          tracking: { trackingRef: "origin/main", trackingOnly: 0, localOnly: 2, fetchedAt: null },
        }}
      />,
    );

    expect(rows()["Lag counted at"]).toBe(
      "main@786f4bb00000 (2 unpushed commits) · local main is 2 first-parent commits newer " +
        "than origin/main (as of last fetch)",
    );
  });

  it("names a tracking-only basis and says the clone has no local trunk", () => {
    // A CI checkout of a PR: origin/main exists, refs/heads/main does not.
    render(
      <FreshnessSummaryStrip
        summary={summary}
        trunk={{
          ...trunk,
          ref: "origin/main",
          label: `origin/main@${TIP.slice(0, 12)}`,
          local: null,
          tracking: null,
          facts: ["no local main"],
        }}
      />,
    );

    expect(rows()["Lag counted at"]).toBe("origin/main@786f4bb00000 · no local main");
  });

  describe("a wiki repository's code identity (ADR-0059:27)", () => {
    const tracked = { ...trunk, facts: [] as string[] };
    const IDENTITY_ERROR =
      "CODEWIKI_TARGET (/work/other) is not the code repository this wiki documents: " +
      `/work/wiki/policy.json records code.root ${"9".repeat(40)}, and that clone does not have ` +
      "999999999999. Every Page would be compared with the wrong code. Point CODEWIKI_TARGET " +
      "at a clone of the repository whose trunk begins at 999999999999.";

    it("qualifies the basis of a shallow clone as unable to verify it", () => {
      render(
        <FreshnessSummaryStrip
          summary={summary}
          trunk={{ ...tracked, tracking: null, facts: ["code identity unverifiable (shallow)"] }}
        />,
      );

      expect(rows()["Lag counted at"]).toBe(
        "upstream/main@786f4bb00000 · code identity unverifiable (shallow)",
      );
    });

    it("qualifies the basis of a wiki repository that recorded none", () => {
      render(
        <FreshnessSummaryStrip
          summary={summary}
          trunk={{ ...tracked, facts: ["code identity not recorded"] }}
        />,
      );

      expect(rows()["Lag counted at"]).toBe(
        "upstream/main@786f4bb00000 · code identity not recorded · local main is 3 first-parent " +
          "commits older than upstream/main (as of fetch 2 hours ago)",
      );
    });

    it("names neither for an in-repo wiki", () => {
      render(<FreshnessSummaryStrip summary={summary} trunk={tracked} />);

      expect(rows()["Lag counted at"]).not.toContain("code identity");
    });

    it("shows a mismatch as the one configuration error, in place of the basis label", () => {
      render(
        <FreshnessSummaryStrip
          summary={summary}
          trunk={{ ...tracked, facts: ["no local main"], identityError: IDENTITY_ERROR }}
        />,
      );

      expect(rows()["Lag counted at"]).toBe(IDENTITY_ERROR);
      expect(rows()["Lag counted at"]).toContain("CODEWIKI_TARGET");
    });

    it("counts the Pages a clone of another repository cannot judge apart from any attention", () => {
      render(
        <FreshnessSummaryStrip
          summary={{
            ...allUnknown,
            citingPages: 3,
            needAttention: 0,
            byAction: { refresh: 0, regenerate: 0, revalidate: 0, investigate: 0 },
            byDrift: { fresh: 0, stale: 0, broken: 0, unknown: 0 },
            wrongRepository: 3,
            lag: {
              known: 0,
              unknown: 3,
              unknownByCause: { "wrong-repository": 3 },
              p50: null,
              p90: null,
              max: null,
            },
          }}
          trunk={null}
          basisFailure={IDENTITY_ERROR}
        />,
      );

      expect(rows().Attention).toBe(
        "0 of 3 citing content Pages need attention. 3 cannot be judged in this clone, which " +
          "failed the wiki's code.root check",
      );
      expect(rows()["Lag counted at"]).toBe(IDENTITY_ERROR);
    });
  });

  it("counts the Pages a shallow clone cannot judge apart, under their remedy and their Lag cause", () => {
    render(
      <FreshnessSummaryStrip
        summary={{
          ...summary,
          areas: noAreas,
          citingPages: 5,
          citingNothing: 0,
          needAttention: 1,
          byAction: { refresh: 1, regenerate: 0, revalidate: 0, investigate: 0 },
          byDrift: { fresh: 0, stale: 1, broken: 0, unknown: 0 },
          byRemedy: { pull: 0, "fetch-full-history": 3, "fetch-then-confirm": 0 },
          wrongRepository: 0,
          lag: {
            known: 2,
            unknown: 3,
            unknownByCause: { "fetch-full-history": 3 },
            p50: 1,
            p90: 2,
            max: { commits: 2, spanMs: DAY },
          },
          oldestAnchor: { sha: "b217ab3", ageMs: 2 * DAY, pages: 1 },
        }}
        trunk={trunk}
      />,
    );

    expect(rows().Attention).toBe(
      "1 of 5 citing content Pages needs attention — 1 stale; suggested 1 refresh. " +
        "3 wait on a Checkout remedy: 3 fetch full history",
    );
    expect(rows().Lag).toBe(
      "p50 1 · p90 2 · max 2 commits over 1 day · 3 Unknown (3 past shallow history) · " +
        "oldest anchor b217ab3, 2 days before the tip (1 Page)",
    );
  });

  it("names each remedy only when some Page waits on it", () => {
    render(
      <FreshnessSummaryStrip
        summary={{ ...summary, byRemedy: { pull: 1, "fetch-full-history": 0, "fetch-then-confirm": 0 } }}
        trunk={trunk}
      />,
    );

    const attention = rows().Attention;
    expect(attention).toContain("1 waits on a Checkout remedy: 1 pull.");
    expect(attention).not.toMatch(/fetch full history/);
  });

  it("says no Area cites code rather than dropping the row", () => {
    render(<FreshnessSummaryStrip summary={{ ...summary, areas: noAreas }} trunk={trunk} />);

    expect(rows().Areas).toBe("No Area Page cites code.");
  });

  it("says Lag is 0 on every measured Area rather than a max of zero", () => {
    render(
      <FreshnessSummaryStrip
        summary={{
          ...summary,
          areas: {
            ...summary.areas,
            needAttention: 0,
            byAction: { refresh: 0, regenerate: 0, revalidate: 0, investigate: 0 },
            byDrift: { fresh: 0, stale: 0, broken: 0, unknown: 0 },
            lag: { known: 9, unknown: 1, unknownByCause: { "off-line": 1 }, p50: 0, p90: 0, max: { commits: 0, spanMs: 0 } },
          },
        }}
        trunk={trunk}
      />,
    );

    expect(rows().Areas).toBe(
      "0 of 9 citing Area Pages need attention. Lag 0 on every measured Area · 1 Unknown " +
        "(1 off trunk). " +
        "Counted apart from content Pages, because an Area cites its whole subsystem.",
    );
  });

  it("never words the clone's position as commits behind", () => {
    render(<FreshnessSummaryStrip summary={summary} trunk={trunk} />);

    const strip = screen.getByRole("region", { name: "Wiki freshness summary" });
    expect(strip.textContent).not.toMatch(/behind/);
  });

  it("omits the tracking comparison when there is no tracking ref to compare", () => {
    render(<FreshnessSummaryStrip summary={summary} trunk={{ ...trunk, tracking: null }} />);

    expect(rows()["Lag counted at"]).toBe("upstream/main@786f4bb00000");
  });

  it("names Pages the sweep could not check inside the figures, not as citing nothing", () => {
    render(
      <FreshnessSummaryStrip
        summary={{
          ...allUnknown,
          citingPages: 2,
          citingNothing: 0,
          unreadable: 2,
          needAttention: 2,
          byAction: { refresh: 0, regenerate: 2, revalidate: 0, investigate: 0 },
          byDrift: { fresh: 0, stale: 0, broken: 0, unknown: 2 },
        }}
        trunk={trunk}
      />,
    );

    const attention = rows().Attention;
    expect(attention).toBe(
      "2 of 2 citing content Pages need attention — 2 unknown; suggested 2 regenerate. " +
        "2 of these could not be checked.",
    );
    expect(attention).not.toMatch(/citing nothing|cites code yet/);
  });

  it("shows Unknown as a count by cause and claims no figure when no Lag is known", () => {
    render(<FreshnessSummaryStrip summary={allUnknown} trunk={trunk} />);

    expect(rows().Lag).toBe("2 Unknown (2 off trunk), so no figure can be claimed.");
  });

  it("blames the missing Trunk, not the anchors, when there is no trunk", () => {
    render(
      <FreshnessSummaryStrip
        summary={{
          ...allUnknown,
          lag: { ...allUnknown.lag, unknownByCause: { "no-trunk": 2 } },
        }}
        trunk={null}
      />,
    );

    const lag = rows().Lag;
    expect(lag).toBe("2 Unknown (2 no trunk), so no figure can be claimed.");
    expect(lag).not.toMatch(/anchor|off trunk/);
  });

  it("says why there is no basis, in Lag's own words, where it names the basis", () => {
    // A stale CODEWIKI_TRUNK_REMOTE is a configuration error to fix, not a
    // clone without trunk history, so the strip says which.
    const failure = lagUnknown("no-trunk", {
      configError:
        'CODEWIKI_TRUNK_REMOTE names the remote "upstream", but this clone has no ' +
        "refs/remotes/upstream/main. Fetch that remote, or unset CODEWIKI_TRUNK_REMOTE.",
    });
    render(
      <FreshnessSummaryStrip
        summary={{ ...allUnknown, lag: { ...allUnknown.lag, unknownByCause: { "no-trunk": 2 } } }}
        trunk={null}
        basisFailure={failure.reason}
      />,
    );

    expect(rows()["Lag counted at"]).toBe(failure.reason);
    expect(rows()["Lag counted at"]).toContain("unset CODEWIKI_TRUNK_REMOTE");
  });

  it("names the treeless clone's remedy rather than a missing trunk", () => {
    const failure = lagUnknown("history-unreadable", { filters: ["tree:0"] });
    render(<FreshnessSummaryStrip summary={allUnknown} trunk={null} basisFailure={failure.reason} />);

    expect(rows()["Lag counted at"]).toContain("Re-clone blobless (--filter=blob:none) or full");
  });

  it("words each cause of an Unknown Lag, the Page's own anchor first", () => {
    render(
      <FreshnessSummaryStrip
        summary={{
          ...summary,
          lag: {
            ...summary.lag,
            known: 197,
            unknown: 4,
            unknownByCause: { "checkout-behind": 1, "off-line": 2, "no-anchor": 1 },
          },
        }}
        trunk={trunk}
      />,
    );

    expect(rows().Lag).toContain(
      "· 4 Unknown (1 no anchor, 2 off trunk, 1 newer than this checkout) ·",
    );
  });

  it("says Lag is 0 everywhere rather than printing a distribution of zeros", () => {
    render(
      <FreshnessSummaryStrip
        summary={{
          ...summary,
          lag: { known: 201, unknown: 0, unknownByCause: {}, p50: 0, p90: 0, max: { commits: 0, spanMs: 0 } },
          oldestAnchor: { sha: "b217ab3", ageMs: 0, pages: 201 },
        }}
        trunk={trunk}
      />,
    );

    expect(rows().Lag).toBe(
      "0 on every measured Page · 0 Unknown · oldest anchor b217ab3, the same day as the tip (201 Pages)",
    );
  });

  it("summarizes an empty wiki as nothing to measure, not as all-clear", () => {
    render(
      <FreshnessSummaryStrip
        summary={{
          citingPages: 0,
          citingNothing: 4,
          unreadable: 0,
          needAttention: 0,
          byAction: { refresh: 0, regenerate: 0, revalidate: 0, investigate: 0 },
          byDrift: { fresh: 0, stale: 0, broken: 0, unknown: 0 },
          byRemedy: { pull: 0, "fetch-full-history": 0, "fetch-then-confirm": 0 },
          wrongRepository: 0,
          lag: { known: 0, unknown: 0, unknownByCause: {}, p50: null, p90: null, max: null },
          oldestAnchor: null,
          areas: noAreas,
        }}
        trunk={null}
      />,
    );

    expect(rows()).toEqual({
      Attention:
        "No content Page cites code yet, so there is nothing to measure. 4 Pages citing " +
        "nothing are left out.",
      Lag: "Nothing to measure.",
      Areas: "No Area Page cites code.",
      "Lag counted at": "No Trunk history CodeWiki can read here, so no Lag can be measured.",
    });
  });
});
