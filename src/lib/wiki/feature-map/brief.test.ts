import { describe, expect, it } from "vitest";
import { featureMapFixture, FIXTURE_CHART_ID } from "@/test/feature-map";
import { hasStateChartIdFormat } from "@/lib/wiki/page/id-format";
import { buildFeatureBrief, pendingChartId, pendingChartsOf } from "./brief";

describe("pendingChartId", () => {
  it("derives a chart id from the description, the same one every time", () => {
    expect(pendingChartId("A chart for the review step.")).toBe("a-chart-for-the-review-step");
    expect(pendingChartId("A chart for the review step.")).toBe(pendingChartId("  a CHART for the review step "));
  });

  it("is always an id a State chart may carry", () => {
    for (const description of [
      "Signing in, from the form to a session.",
      "Révision d'une page — étape 2",
      "!!!",
      "word ".repeat(40),
    ]) {
      expect(hasStateChartIdFormat(pendingChartId(description))).toBe(true);
    }
  });

  it("stops at a word end inside its length limit", () => {
    const id = pendingChartId("planning a batch of pages from proposal to publication and reconciliation");
    expect(id.length).toBeLessThanOrEqual(48);
    expect(id).toBe("planning-a-batch-of-pages-from-proposal-to");
  });
});

describe("buildFeatureBrief", () => {
  it("says what each Feature has and what it is waiting for", () => {
    const { map, features, pages } = featureMapFixture();
    const brief = buildFeatureBrief(map, 100_000);
    const plan = brief.features.find((feature) => feature.id === features.plan.featureId);

    expect(plan).toEqual({
      id: features.plan.featureId,
      name: "Plan the next batch",
      goal: "Goal of Plan the next batch.",
      boundary: "Boundary of Plan the next batch.",
      pages: [pages.plan, pages.deleted],
      pagesToWrite: ["A Page on the review queue."],
      stateChart: "applicable",
      charts: [`${pages.chartOwner}#${FIXTURE_CHART_ID}`],
      chartsToWrite: [{ chartId: "a-chart-for-the-review-step", task: "A chart for the review step." }],
    });
    expect(pendingChartsOf(map.features.find((feature) => feature.featureId === features.plan.featureId)!)).toEqual(
      plan!.chartsToWrite,
    );
    expect(brief.unknowns).toEqual(map.unknowns);
    expect(brief.omitted).toBe(0);
  });

  it("puts the Features that wait for a Page or a chart first", () => {
    const { map, features } = featureMapFixture();
    const brief = buildFeatureBrief(map, 100_000);
    const waiting = brief.features.filter((feature) => feature.pagesToWrite.length + feature.chartsToWrite.length > 0);
    expect(waiting.length).toBeGreaterThan(0);
    expect(brief.features.slice(0, waiting.length)).toEqual(waiting);
    expect(brief.features[0].id).toBe(features.plan.featureId);
  });

  it("stays inside its budget and counts what it left out", () => {
    const { map } = featureMapFixture();
    const brief = buildFeatureBrief(map, 600);
    expect(JSON.stringify(brief.features).length).toBeLessThanOrEqual(600);
    expect(brief.omitted).toBe(map.features.length - brief.features.length);
    expect(brief.omitted).toBeGreaterThan(0);
  });
});
