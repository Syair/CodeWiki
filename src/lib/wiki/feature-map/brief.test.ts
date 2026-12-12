import { describe, expect, it } from "vitest";
import { featureMapFixture, FIXTURE_CHART_ID, testFeature, testMap } from "@/test/feature-map";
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
  function oversized() {
    return testMap(Array.from({ length: 60 }, (_, i) => testFeature(`Item ${i}`, {
      files: [`src/${i}.ts`],
      pages: i < 31 ? [] : [{ state: "pending", description: "Explain." }],
    })));
  }

  it("reserves the named tail, follows file focus, and counts pending omissions separately", () => {
    const map = oversized();
    const focus = { featureId: map.features[59].featureId, focusFiles: ["src/45.ts"] };
    const first = buildFeatureBrief(map, 900, focus);
    expect(first.features.slice(0, 2).map(f => f.name)).toEqual(["Item 59", "Item 45"]);
    expect(first.omittedPending).toBe(29 - first.features.length);
    expect(first.omitted).toBe(60 - first.features.length);
    expect(buildFeatureBrief(map, 900, focus)).toEqual(first);
    expect(buildFeatureBrief(map, 900, { focusFiles: ["src/57.ts"] }).features[0].name).toBe("Item 57");
  });

  it("rotates equally relevant work and skips oversized entries without hiding a lost target", () => {
    const map = oversized();
    const first = buildFeatureBrief(map, 900);
    const next = buildFeatureBrief(map, 900, { rotateAfter: first.nextAfter });
    expect(next.features[0].name).toBe(`Item ${31 + first.features.length}`);
    map.features[59].boundary = "a".repeat(2000);
    const huge = buildFeatureBrief(map, 900, { featureId: map.features[59].featureId });
    expect(huge.targetOmitted).toBe("budget");
    expect(huge.features.length).toBeGreaterThan(0);
    expect(buildFeatureBrief(map, 900, { featureId: "retired" }).targetOmitted).toBe("missing");
  });

  it("includes local hand-offs and peers in the same domain ahead of unrelated work", () => {
    const { map, features } = featureMapFixture();
    features.read.handsOverTo = [{ featureId: features.plan.featureId }];
    // The fixture's schema has parsed its own copy.
    map.features.find(f => f.featureId === features.read.featureId)!.handsOverTo = features.read.handsOverTo;
    const brief = buildFeatureBrief(map, 100_000, { focusFiles: ["src/plan.ts"] });
    expect(brief.features.slice(0, 3).map(f => f.id)).toEqual([
      features.plan.featureId, features.read.featureId, features.build.featureId,
    ]);
  });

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
