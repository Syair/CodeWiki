import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type {
  FreshnessFigures,
  TrunkBasisReading,
  WikiFreshnessSummary,
} from "@/lib/wiki/freshness-summary";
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
  byRemedy: { pull: 0, "fetch-full-history": 0 },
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
  byRemedy: { pull: 0, "fetch-full-history": 0 },
  lag: { known: 201, unknown: 0, unknownByCause: {}, p50: 4, p90: 9, max: { commits: 23, spanMs: 35 * DAY } },
  oldestAnchor: { sha: "b217ab3", ageMs: 69 * DAY, pages: 3 },
  areas: {
    citingPages: 9,
    unreadable: 0,
    needAttention: 3,
    byAction: { refresh: 0, regenerate: 2, revalidate: 0, investigate: 1 },
    byDrift: { fresh: 2, stale: 0, broken: 1, unknown: 0 },
    byRemedy: { pull: 0, "fetch-full-history": 0 },
    lag: { known: 9, unknown: 0, unknownByCause: {}, p50: 60, p90: 140, max: { commits: 140, spanMs: 35 * DAY } },
    oldestAnchor: { sha: "0a0a0a0", ageMs: 90 * DAY, pages: 1 },
  },
};

const trunk: TrunkBasisReading = {
  trunk: "main",
  ref: "main",
  label: `main@${"786f4bb".padEnd(12, "0")}`,
  tip: "786f4bb".padEnd(40, "0"),
  tipAt: Date.UTC(2026, 8, 20),
  measuredAt: Date.UTC(2026, 8, 21, 12),
  unpushed: null,
  local: { tip: "786f4bb".padEnd(40, "0") },
  facts: [],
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
  it("states content attention, its Lag with span, the Areas apart, and where Lag was counted", () => {
    render(<FreshnessSummaryStrip summary={summary} trunk={trunk} headSha="784ade4" />);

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
        "main@786f4bb · local main is 3 first-parent commits older than upstream/main " +
        "(as of fetch 2 hours ago)",
    });
  });

  it("labels the tip row as where Lag was counted, since Attention is Drift at HEAD", () => {
    render(<FreshnessSummaryStrip summary={summary} trunk={trunk} headSha="784ade4" />);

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
          tracking: { trackingRef: "origin/main", trackingOnly: 0, localOnly: 0, fetchedAt: null },
        }}
        headSha="784ade4"
      />,
    );

    expect(rows()["Lag counted at"]).toBe(
      "main@786f4bb · local main matches origin/main (as of last fetch)",
    );
  });

  it("names the tip by the basis ref that held it, not by a stale local trunk", () => {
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
        headSha="784ade4"
      />,
    );

    expect(rows()["Lag counted at"]).toBe(
      "origin/main@abc1234 · local main is 2 first-parent commits older than origin/main " +
        "(as of last fetch)",
    );
  });

  it("says no Area cites code rather than dropping the row", () => {
    render(
      <FreshnessSummaryStrip summary={{ ...summary, areas: noAreas }} trunk={trunk} headSha="784ade4" />,
    );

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
        headSha="784ade4"
      />,
    );

    expect(rows().Areas).toBe(
      "0 of 9 citing Area Pages need attention. Lag 0 on every measured Area · 1 Unknown. " +
        "Counted apart from content Pages, because an Area cites its whole subsystem.",
    );
  });

  it("abbreviates the tip as long as git abbreviated HEAD, as the header does", () => {
    render(
      <FreshnessSummaryStrip
        summary={summary}
        trunk={{ ...trunk, tip: "786f4bb1c".padEnd(40, "0"), tracking: null }}
        headSha="784ade4f0"
      />,
    );

    expect(rows()["Lag counted at"]).toBe("main@786f4bb1c");
  });

  it("never words the clone's position as commits behind", () => {
    render(<FreshnessSummaryStrip summary={summary} trunk={trunk} headSha="784ade4" />);

    const strip = screen.getByRole("region", { name: "Wiki freshness summary" });
    expect(strip.textContent).not.toMatch(/behind/);
  });

  it("omits the tracking comparison when there is no tracking ref to compare", () => {
    render(
      <FreshnessSummaryStrip
        summary={summary}
        trunk={{ ...trunk, tracking: null }}
        headSha="784ade4"
      />,
    );

    expect(rows()["Lag counted at"]).toBe("main@786f4bb");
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
        headSha="786f4bb"
      />,
    );

    const attention = rows().Attention;
    expect(attention).toBe(
      "2 of 2 citing content Pages need attention — 2 unknown; suggested 2 regenerate. " +
        "2 of these could not be checked.",
    );
    expect(attention).not.toMatch(/citing nothing|cites code yet/);
  });

  it("shows Unknown as a count and claims no figure when no Lag is known", () => {
    render(<FreshnessSummaryStrip summary={allUnknown} trunk={trunk} headSha="784ade4" />);

    const lag = rows().Lag;
    expect(lag).toMatch(/^2 Unknown/);
    expect(lag).not.toMatch(/p50|max|\b0\b/);
    // A trunk exists, so the Unknowns are the Pages' own anchors.
    expect(lag).toMatch(/Freshness anchor/);
  });

  it("blames the missing Trunk history, not the anchors, when there is no trunk", () => {
    render(<FreshnessSummaryStrip summary={allUnknown} trunk={null} headSha="784ade4" />);

    const lag = rows().Lag;
    expect(lag).toBe("2 Unknown: no Trunk history to count against, so no figure can be claimed.");
    expect(lag).not.toMatch(/anchor/);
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
        headSha="784ade4"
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
          byRemedy: { pull: 0, "fetch-full-history": 0 },
          lag: { known: 0, unknown: 0, unknownByCause: {}, p50: null, p90: null, max: null },
          oldestAnchor: null,
          areas: noAreas,
        }}
        trunk={null}
        headSha={null}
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
