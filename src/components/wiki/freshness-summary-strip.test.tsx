import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { TrunkTip, WikiFreshnessSummary } from "@/lib/wiki/freshness-summary";
import { FreshnessSummaryStrip } from "./freshness-summary-strip";

const DAY = 24 * 60 * 60 * 1000;

/** The dogfood wiki's own numbers when this strip was designed. */
const summary: WikiFreshnessSummary = {
  citingPages: 201,
  citingNothing: 15,
  unreadable: 0,
  needAttention: 147,
  byAction: { refresh: 66, regenerate: 26, revalidate: 0, investigate: 55 },
  byDrift: { fresh: 0, stale: 92, broken: 55, unknown: 0 },
  lag: { known: 201, unknown: 0, p50: 4, p90: 9, max: { commits: 23, spanMs: 35 * DAY } },
  oldestAnchor: { sha: "b217ab3", ageMs: 69 * DAY, pages: 3 },
};

const trunk: TrunkTip = {
  trunk: "main",
  tip: "786f4bb".padEnd(40, "0"),
  tipAt: Date.UTC(2026, 8, 20),
  origin: { remoteRef: "origin/main", originOnly: 3, localOnly: 0 },
};

/** A citing wiki whose every Lag is Unknown, so no figure can be claimed. */
const allUnknown: WikiFreshnessSummary = {
  ...summary,
  citingPages: 2,
  citingNothing: 0,
  needAttention: 2,
  byAction: { refresh: 0, regenerate: 1, revalidate: 1, investigate: 0 },
  byDrift: { fresh: 1, stale: 1, broken: 0, unknown: 0 },
  lag: { known: 0, unknown: 2, p50: null, p90: null, max: null },
  oldestAnchor: null,
};

/** The strip's three rows as a screen reader reaches them: term → definition. */
function rows(): Record<string, string> {
  const strip = screen.getByRole("region", { name: "Wiki freshness summary" });
  const terms = within(strip).getAllByRole("term");
  const definitions = within(strip).getAllByRole("definition");
  return Object.fromEntries(
    terms.map((term, index) => [term.textContent, definitions[index]?.textContent]),
  );
}

describe("FreshnessSummaryStrip", () => {
  it("states attention, the Lag distribution with its span, and where Lag was counted", () => {
    render(<FreshnessSummaryStrip summary={summary} trunk={trunk} headSha="784ade4" />);

    expect(rows()).toEqual({
      Attention:
        "147 of 201 citing Pages need attention — 55 broken · 92 stale; suggested " +
        "66 refresh · 26 regenerate · 55 investigate. 15 Pages citing nothing are left out.",
      Lag:
        "p50 4 · p90 9 · max 23 commits over 5 weeks · 0 Unknown · oldest anchor " +
        "b217ab3, 2 months before the tip (3 Pages)",
      "Lag counted at":
        "main@786f4bb · local main is 3 first-parent commits older than origin/main " +
        "(as of last fetch)",
    });
  });

  it("labels the tip row as where Lag was counted, since Attention is Drift at HEAD", () => {
    render(<FreshnessSummaryStrip summary={summary} trunk={trunk} headSha="784ade4" />);

    const strip = screen.getByRole("region", { name: "Wiki freshness summary" });
    expect(within(strip).getAllByRole("term").map((term) => term.textContent)).toEqual([
      "Attention",
      "Lag",
      "Lag counted at",
    ]);
  });

  it("abbreviates the tip as long as git abbreviated HEAD, as the header does", () => {
    render(
      <FreshnessSummaryStrip
        summary={summary}
        trunk={{ ...trunk, tip: "786f4bb1c".padEnd(40, "0"), origin: null }}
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

  it("omits the origin comparison when there is no tracking ref to compare", () => {
    render(
      <FreshnessSummaryStrip
        summary={summary}
        trunk={{ ...trunk, origin: null }}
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
      "2 of 2 citing Pages need attention — 2 unknown; suggested 2 regenerate. " +
        "2 of these could not be checked.",
    );
    expect(attention).not.toMatch(/citing nothing|No Page cites/);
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
          lag: { known: 201, unknown: 0, p50: 0, p90: 0, max: { commits: 0, spanMs: 0 } },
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
          lag: { known: 0, unknown: 0, p50: null, p90: null, max: null },
          oldestAnchor: null,
        }}
        trunk={null}
        headSha={null}
      />,
    );

    expect(rows()).toEqual({
      Attention:
        "No Page cites code yet, so there is nothing to measure. 4 Pages citing nothing are left out.",
      Lag: "Nothing to measure.",
      "Lag counted at": "No Trunk history CodeWiki can read here, so no Lag can be measured.",
    });
  });
});
