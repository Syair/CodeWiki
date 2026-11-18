import { describe, expect, it } from "vitest";
import { newPageId } from "@/lib/wiki/page/id";
import { newFeatureDomainId, newFeatureId, newFeatureMapId, type FeatureDomainId } from "./id";
import {
  chartLinksOf,
  countFeatures,
  domainPath,
  featuresLinkingChart,
  featuresLinkingPage,
  findFeature,
  findRetiredFeature,
  linkedCharts,
  outlineFeatureMap,
} from "./outline";
import { FeatureMapSchema, type Feature, type FeatureMap } from "./schema";

const growing = newFeatureDomainId();
const planning = newFeatureDomainId();
const reading = newFeatureDomainId();
const planPage = newPageId();
const chartPage = newPageId();
const readerPage = newPageId();

function feature(
  name: string,
  domainId: FeatureDomainId | null,
  links: Pick<Feature, "pages" | "stateCharts">,
): Feature {
  return {
    featureId: newFeatureId(),
    name,
    userGoal: `Goal of ${name}.`,
    actor: "A developer",
    expectedOutcome: `Outcome of ${name}.`,
    boundary: `Boundary of ${name}.`,
    nonGoals: [],
    domainId,
    evidence: [
      { reference: { kind: "file", path: `src/${name}.ts` }, capture: { state: "uncaptured" } },
    ],
    ...links,
  };
}

const planningRun = { state: "linked", ownerPageId: chartPage, chartId: "planning-run" } as const;

const build = feature("Build the initial wiki", planning, {
  pages: [{ state: "linked", pageId: planPage }],
  stateCharts: { applicability: "applicable", reason: "It has states.", links: [planningRun] },
});
const plan = feature("Plan the next batch", planning, {
  pages: [
    { state: "linked", pageId: planPage },
    { state: "pending", description: "A Page on the queue." },
  ],
  stateCharts: {
    applicability: "applicable",
    reason: "It has states.",
    links: [planningRun, { state: "pending", description: "A chart for review." }],
  },
});
const regenerate = feature("Regenerate a Page", growing, {
  pages: [{ state: "linked", pageId: readerPage }],
  stateCharts: { applicability: "undetermined", reason: "Not judged yet." },
});
const read = feature("Read a Page", reading, {
  pages: [{ state: "linked", pageId: readerPage }],
  stateCharts: { applicability: "not-applicable", reason: "Nothing to wait for." },
});
const stray = feature("Check freshness from a terminal", null, {
  pages: [],
  stateCharts: { applicability: "not-applicable", reason: "One command, one answer." },
});

/** Parsed through the schema, so the fixture is a map the loader would accept. */
const map: FeatureMap = FeatureMapSchema.parse({
  schemaVersion: 2,
  mapId: newFeatureMapId(),
  appScope: "An app.",
  checkedScope: [],
  unknowns: [],
  // The nested Feature domain is listed before its parent, as a hand-written file may list it.
  featureDomains: [
    { domainId: planning, name: "Planning", parentDomainId: growing },
    { domainId: growing, name: "Growing the wiki", parentDomainId: null },
    { domainId: reading, name: "Reading", parentDomainId: null },
  ],
  features: [build, read, plan, stray, regenerate],
  retiredFeatures: [],
} satisfies FeatureMap);

describe("outlineFeatureMap", () => {
  it("nests Feature domains and keeps the file's order at every level", () => {
    const { roots, ungrouped } = outlineFeatureMap(map);

    expect(roots.map((node) => node.domain.name)).toEqual(["Growing the wiki", "Reading"]);
    const [grow] = roots;
    expect(grow?.features.map((f) => f.name)).toEqual(["Regenerate a Page"]);
    expect(grow?.children.map((node) => node.domain.name)).toEqual(["Planning"]);
    expect(grow?.children[0]?.features.map((f) => f.name)).toEqual([
      "Build the initial wiki",
      "Plan the next batch",
    ]);
    expect(ungrouped.map((f) => f.name)).toEqual(["Check freshness from a terminal"]);
  });

  it("counts the Features of a Feature domain at every depth", () => {
    const { roots } = outlineFeatureMap(map);
    expect(roots.map(countFeatures)).toEqual([3, 1]);
  });

  it("places every Feature exactly once", () => {
    const { roots, ungrouped } = outlineFeatureMap(map);
    const placed = (nodes: typeof roots): Feature[] =>
      nodes.flatMap((node) => [...node.features, ...placed(node.children)]);

    expect([...placed(roots), ...ungrouped].map((f) => f.featureId).sort()).toEqual(
      map.features.map((f) => f.featureId).sort(),
    );
  });
});

describe("finding a Feature on the map", () => {
  it("finds a Feature by its id and never by its name", () => {
    expect(findFeature(map, plan.featureId)?.name).toBe("Plan the next batch");
    expect(findFeature(map, newFeatureId())).toBeNull();
  });

  it("lists the Feature domains to open, outermost first", () => {
    expect(domainPath(map, plan).map((domain) => domain.name)).toEqual([
      "Growing the wiki",
      "Planning",
    ]);
    expect(domainPath(map, read).map((domain) => domain.name)).toEqual(["Reading"]);
    expect(domainPath(map, stray)).toEqual([]);
  });
});

describe("the links from a Page back to its Features", () => {
  it("returns every Feature that links the Page, in the map's order", () => {
    expect(featuresLinkingPage(map, readerPage).map(({ feature }) => feature.name)).toEqual([
      "Read a Page",
      "Regenerate a Page",
    ]);
  });

  it("counts a Feature that links only a State chart of the Page", () => {
    expect(
      featuresLinkingPage(map, chartPage).map(({ feature, linksPage, chartIds }) => [
        feature.name,
        linksPage,
        chartIds,
      ]),
    ).toEqual([
      ["Build the initial wiki", false, ["planning-run"]],
      ["Plan the next batch", false, ["planning-run"]],
    ]);
  });

  it("matches a Page id whatever its case, as a URL may spell it", () => {
    expect(featuresLinkingPage(map, readerPage.toLowerCase())).toHaveLength(2);
  });

  it("invents no Feature for a Page that none links, and ignores pending links", () => {
    expect(featuresLinkingPage(map, newPageId())).toEqual([]);
  });
});

describe("State charts on the map", () => {
  it("lists the linked charts of a Feature, and none where a chart is not applicable", () => {
    expect(chartLinksOf(plan)).toEqual([{ ownerPageId: chartPage, chartId: "planning-run" }]);
    expect(chartLinksOf(read)).toEqual([]);
    expect(chartLinksOf(regenerate)).toEqual([]);
  });

  it("names a chart that several Features link once", () => {
    expect(linkedCharts(map)).toEqual([{ ownerPageId: chartPage, chartId: "planning-run" }]);
  });

  it("returns every Feature that links a chart", () => {
    expect(featuresLinkingChart(map, chartPage, "planning-run").map((f) => f.name)).toEqual([
      "Build the initial wiki",
      "Plan the next batch",
    ]);
    expect(featuresLinkingChart(map, chartPage, "another-chart")).toEqual([]);
    expect(featuresLinkingChart(map, planPage, "planning-run")).toEqual([]);
  });
});

describe("a Feature the map retired", () => {
  const split = newFeatureId();
  const merged = newFeatureId();
  const removed = newFeatureId();
  const withRetired: FeatureMap = FeatureMapSchema.parse({
    ...map,
    retiredFeatures: [
      // `split` became `merged` and `plan`; `merged` was itself retired into `build` later.
      { featureId: split, name: "Plan and build", successors: [merged, plan.featureId] },
      { featureId: merged, name: "Build", successors: [build.featureId] },
      { featureId: removed, name: "Export to PDF", successors: [] },
    ],
  } satisfies FeatureMap);

  it("says where a split Feature went, through any successor retired in its turn", () => {
    const found = findRetiredFeature(withRetired, split);

    expect(found?.retired.name).toBe("Plan and build");
    expect(found?.successors.map((feature) => feature.name)).toEqual([
      "Build the initial wiki",
      "Plan the next batch",
    ]);
  });

  it("says a removed Feature was removed, with no successor", () => {
    expect(findRetiredFeature(withRetired, removed)).toMatchObject({
      retired: { name: "Export to PDF" },
      successors: [],
    });
  });

  it("answers nothing for an id the map never held, and for a Feature that is still one", () => {
    expect(findRetiredFeature(withRetired, newFeatureId())).toBeNull();
    expect(findRetiredFeature(withRetired, plan.featureId)).toBeNull();
  });

  it("is never found as a Feature", () => {
    expect(findFeature(withRetired, split)).toBeNull();
  });
});
