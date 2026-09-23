import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { TrunkTip, WikiFreshnessSummary } from "@/lib/wiki/freshness-summary";
import { FreshnessSummaryStrip } from "./freshness-summary-strip";

const DAY = 24 * 60 * 60 * 1000;

/** The dogfood wiki's own numbers when this strip was designed. */
const summary: WikiFreshnessSummary = {
  citingPages: 201,
  citingNothing: 15,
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
  it("states attention, the Lag distribution with its span, and where it was measured", () => {
    render(<FreshnessSummaryStrip summary={summary} trunk={trunk} />);

    expect(rows()).toEqual({
      Attention:
        "147 of 201 citing Pages need attention — 55 broken · 92 stale; suggested " +
        "66 refresh · 26 regenerate · 55 investigate. 15 Pages citing nothing are left out.",
      Lag:
        "p50 4 · p90 9 · max 23 commits over 5 weeks · 0 Unknown · oldest anchor " +
        "b217ab3, 2 months before the tip (3 Pages)",
      "Measured at":
        "main@786f4bb · local main is 3 first-parent commits older than origin/main " +
        "(as of last fetch)",
    });
  });

  it("never words the clone's position as commits behind", () => {
    render(<FreshnessSummaryStrip summary={summary} trunk={trunk} />);

    const strip = screen.getByRole("region", { name: "Wiki freshness summary" });
    expect(strip.textContent).not.toMatch(/behind/);
  });

  it("omits the origin comparison when there is no tracking ref to compare", () => {
    render(<FreshnessSummaryStrip summary={summary} trunk={{ ...trunk, origin: null }} />);

    expect(rows()["Measured at"]).toBe("main@786f4bb");
  });

  it("shows Unknown as a count and claims no figure when no Lag is known", () => {
    render(
      <FreshnessSummaryStrip
        summary={{
          ...summary,
          citingPages: 2,
          citingNothing: 0,
          needAttention: 2,
          byAction: { refresh: 0, regenerate: 1, revalidate: 1, investigate: 0 },
          byDrift: { fresh: 1, stale: 1, broken: 0, unknown: 0 },
          lag: { known: 0, unknown: 2, p50: null, p90: null, max: null },
          oldestAnchor: null,
        }}
        trunk={trunk}
      />,
    );

    const lag = rows().Lag;
    expect(lag).toMatch(/^2 Unknown/);
    expect(lag).not.toMatch(/p50|max|\b0\b/);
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
          needAttention: 0,
          byAction: { refresh: 0, regenerate: 0, revalidate: 0, investigate: 0 },
          byDrift: { fresh: 0, stale: 0, broken: 0, unknown: 0 },
          lag: { known: 0, unknown: 0, p50: null, p90: null, max: null },
          oldestAnchor: null,
        }}
        trunk={null}
      />,
    );

    expect(rows()).toEqual({
      Attention:
        "No Page cites code yet, so there is nothing to measure. 4 Pages citing nothing are left out.",
      Lag: "Nothing to measure.",
      "Measured at": "No Trunk history CodeWiki can read here, so no Lag can be measured.",
    });
  });
});
