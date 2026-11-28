import { describe, expect, it } from "vitest";
import { newPageId } from "@/lib/wiki/page/id";
import { featureMapFixture, testFeature as feature, testMap as mapOf } from "@/test/feature-map";
import { relatedFeatures, relateFeatures, sharedThings, strongestKind } from "./relations";
import type { Feature, FeatureMap } from "./schema";

/** One pair of each kind, and a Feature that relates to nothing. */
function oneOfEach() {
  const [chartOwner, shared] = [newPageId(), newPageId()];
  const chart = { ownerPageId: chartOwner, chartId: "one-task" };
  const features = {
    start: feature("start", { charts: [chart] }),
    finish: feature("finish", { charts: [chart] }),
    read: feature("read", { pages: [{ state: "linked", pageId: shared }] }),
    search: feature("search", { pages: [{ state: "linked", pageId: shared }] }),
    sweep: feature("sweep", { files: ["src/sweep.ts", "src/shared.ts"] }),
    status: feature("status", { files: ["src/shared.ts"] }),
    alone: feature("alone"),
  };
  return { features, chart, shared, map: mapOf(Object.values(features)) };
}

const names = (map: FeatureMap) =>
  relateFeatures(map).map(({ a, b, reasons }) => `${a.name}-${b.name}: ${reasons.map((r) => r.kind).join("+")}`);

describe("relateFeatures", () => {
  it("joins one pair for a shared State chart, one for a shared Page and one for a shared source file", () => {
    const { map, chart, shared } = oneOfEach();

    expect(names(map)).toEqual(["start-finish: state-chart", "read-search: page", "sweep-status: source-file"]);
    const [byChart, byPage, byFile] = relateFeatures(map);
    expect(byChart!.reasons).toEqual([{ kind: "state-chart", ...chart }]);
    expect(byPage!.reasons).toEqual([{ kind: "page", pageId: shared }]);
    expect(byFile!.reasons).toEqual([{ kind: "source-file", path: "src/shared.ts" }]);
  });

  it("gives a Feature that shares nothing no relation", () => {
    const { map, features } = oneOfEach();

    expect(relatedFeatures(relateFeatures(map), features.alone)).toEqual([]);
    const ends = relateFeatures(map).flatMap(({ a, b }) => [a.featureId, b.featureId]);
    expect(ends).not.toContain(features.alone.featureId);
    expect(ends).toContain(features.status.featureId);
  });

  it("keeps every reason of a pair that relates in more than one way, strongest first", () => {
    const [chartOwner, shared] = [newPageId(), newPageId()];
    const chart = { ownerPageId: chartOwner, chartId: "one-task" };
    const both = { pages: [{ state: "linked", pageId: shared }] as Feature["pages"], files: ["src/both.ts"] };
    const map = mapOf([feature("first", { ...both, charts: [chart] }), feature("second", { ...both, charts: [chart] })]);

    const [relation, ...rest] = relateFeatures(map);
    expect(rest).toEqual([]);
    expect(relation!.reasons.map((reason) => reason.kind)).toEqual(["state-chart", "page", "source-file"]);
    expect(strongestKind(relation!)).toBe("state-chart");
  });

  it("never joins on a link that waits for its Page or its State chart", () => {
    const waiting = (name: string) => ({
      ...feature(name, { pages: [{ state: "pending", description: "The same words." }] }),
      stateCharts: {
        applicability: "applicable" as const,
        reason: "It moves through screens.",
        links: [{ state: "pending" as const, description: "The same chart, in words." }],
      },
    });

    expect(relateFeatures(mapOf([waiting("one"), waiting("two")]))).toEqual([]);
  });

  it("counts a file once for a Feature that cites it through two symbols", () => {
    const twice = {
      ...feature("twice"),
      evidence: ["open", "close"].map((symbol) => ({
        reference: { kind: "symbol" as const, path: "src/shared.ts", symbol },
        capture: { state: "uncaptured" as const },
      })),
    };
    const map = mapOf([twice, feature("once", { files: ["src/shared.ts"] })]);

    expect(relateFeatures(map).map((relation) => relation.reasons)).toEqual([
      [{ kind: "source-file", path: "src/shared.ts" }],
    ]);
  });

  it("returns the pairs in the map's order, and the same list on every ask", () => {
    const { map } = featureMapFixture();

    // build and plan share a Page, a State chart; regenerate and read share a Page.
    expect(names(map)).toEqual([
      "Build the initial wiki-Plan the next batch: state-chart+page",
      "Read a Page-Regenerate a Page: page",
    ]);
    expect(relateFeatures(map)).toEqual(relateFeatures(map));
  });

  it("lists the Features related to one Feature in the map's order, whichever end it is", () => {
    const { map, features } = featureMapFixture();
    const relations = relateFeatures(map);

    expect(relatedFeatures(relations, features.plan).map((r) => r.feature.name)).toEqual(["Build the initial wiki"]);
    expect(relatedFeatures(relations, features.read).map((r) => r.feature.name)).toEqual(["Regenerate a Page"]);
  });
});

describe("hand-overs as relations", () => {
  /** `sign-in` hands over to `search`, which comes first in the map, and to a Feature of another project. */
  function handingOver() {
    const search = feature("search");
    const signIn = feature("sign-in");
    signIn.handsOverTo = [
      { featureId: search.featureId },
      { projectId: "01M7E2E000000000000000000B" as never, featureId: "01M7E2E000000000000000000F" as never },
    ];
    return { search, signIn, map: mapOf([search, signIn]) };
  }

  it("joins the two Features of a hand-over, its direction kept in the reason", () => {
    const { map, search, signIn } = handingOver();

    expect(names(map)).toEqual(["search-sign-in: hand-over"]);
    expect(relateFeatures(map)[0]!.reasons).toEqual([
      {
        kind: "hand-over",
        from: { featureId: signIn.featureId, name: "sign-in" },
        to: { featureId: search.featureId, name: "search" },
      },
    ]);
  });

  it("ranks a hand-over after a shared State chart and before a shared Page", () => {
    const chart = { ownerPageId: newPageId(), chartId: "one-task" };
    const page = newPageId();
    const a = feature("a", { charts: [chart], pages: [{ state: "linked", pageId: page }] });
    const b = feature("b", { charts: [chart], pages: [{ state: "linked", pageId: page }] });
    a.handsOverTo = [{ featureId: b.featureId }];

    expect(names(mapOf([a, b]))).toEqual(["a-b: state-chart+hand-over+page"]);
  });

  it("relates nothing through a hand-over to another project: the map holds one end of it", () => {
    const { map } = handingOver();

    expect(relateFeatures(map)).toHaveLength(1);
  });
});

describe("sharedThings", () => {
  it("lists every thing the map names once, in the order it is first named, with every Feature that names it", () => {
    const { map, features, chart, shared } = oneOfEach();
    const things = sharedThings(map);

    expect(things.slice(0, 2)).toEqual([
      { reason: { kind: "state-chart", ...chart }, features: [features.start, features.finish] },
      { reason: { kind: "source-file", path: "src/start.ts" }, features: [features.start] },
    ]);
    expect(things.find(({ reason }) => reason.kind === "page")).toEqual({
      reason: { kind: "page", pageId: shared },
      features: [features.read, features.search],
    });
    expect(things.find(({ reason }) => reason.kind === "source-file" && reason.path === "src/shared.ts")!.features)
      .toEqual([features.sweep, features.status]);
  });
});
