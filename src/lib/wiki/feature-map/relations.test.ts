import { describe, expect, it } from "vitest";
import { newPageId } from "@/lib/wiki/page/id";
import type { PageId } from "@/lib/wiki/page/id-format";
import { featureMapFixture } from "@/test/feature-map";
import { newFeatureDomainId, newFeatureId, newFeatureMapId, type FeatureDomainId } from "./id";
import { appLayer, chartMarkOf, domainLayer, NO_DOMAIN } from "./layers";
import { relatedFeatures, relateFeatures, strongestKind } from "./relations";
import { FeatureMapSchema, type Feature, type FeatureMap } from "./schema";

type Links = {
  pages?: Feature["pages"];
  charts?: { ownerPageId: PageId; chartId: string }[];
  files?: string[];
  domainId?: FeatureDomainId | null;
};

function feature(name: string, links: Links = {}): Feature {
  return {
    featureId: newFeatureId(),
    name,
    userGoal: `Goal of ${name}.`,
    actor: "A maintainer",
    expectedOutcome: `Outcome of ${name}.`,
    boundary: `Boundary of ${name}.`,
    nonGoals: [],
    domainId: links.domainId ?? null,
    evidence: (links.files ?? [`src/${name}.ts`]).map((path) => ({
      reference: { kind: "file", path },
      capture: { state: "uncaptured" },
    })),
    pages: links.pages ?? [],
    stateCharts: links.charts
      ? {
          applicability: "applicable",
          reason: "It moves through screens.",
          links: links.charts.map((chart) => ({ state: "linked", ...chart })),
        }
      : { applicability: "not-applicable", reason: "One step." },
  };
}

function mapOf(features: Feature[], featureDomains: FeatureMap["featureDomains"] = []): FeatureMap {
  return FeatureMapSchema.parse({
    schemaVersion: 2,
    mapId: newFeatureMapId(),
    appScope: "An app.",
    checkedScope: [],
    unknowns: [],
    featureDomains,
    features,
    retiredFeatures: [],
  } satisfies FeatureMap);
}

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

describe("appLayer", () => {
  it("shows the top-level Feature domains, then the Features of none, and no nested Feature domain", () => {
    const { map } = featureMapFixture();

    expect(appLayer(map).domains).toEqual([
      expect.objectContaining({ name: "Growing the wiki", features: 3, withStateChart: 2 }),
      expect.objectContaining({ name: "Reading", features: 1, withStateChart: 0 }),
      { key: NO_DOMAIN, name: "Not in a Feature domain", features: 1, withStateChart: 0 },
    ]);
  });

  it("draws one line between two Feature domains whose Features relate, with how many pairs", () => {
    const { map } = featureMapFixture();

    // build–plan relate inside "Growing the wiki": no line. regenerate–read cross to "Reading".
    expect(appLayer(map).lines).toEqual([{ a: 0, b: 1, count: 1, kind: "page" }]);
  });

  it("has no place for the Features of none when every Feature is grouped", () => {
    const domainId = newFeatureDomainId();
    const map = mapOf([feature("only", { domainId })], [{ domainId, name: "All of it", parentDomainId: null }]);

    expect(appLayer(map).domains.map((domain) => domain.name)).toEqual(["All of it"]);
    expect(domainLayer(map, NO_DOMAIN)).toBeNull();
  });
});

describe("domainLayer", () => {
  it("shows a Feature domain's own Features, its nested Feature domains, and related Features from outside", () => {
    const { map, domains } = featureMapFixture();
    const layer = domainLayer(map, domains.growing)!;

    expect(layer.name).toBe("Growing the wiki");
    expect(layer.ancestors).toEqual([]);
    expect(
      layer.nodes.map((node) => (node.kind === "domain" ? `domain ${node.domain.name}` : `${node.kind} ${node.feature.name}`)),
    ).toEqual(["feature Regenerate a Page", "domain Planning", "outside Read a Page"]);
    // The nested Feature domain is one node: it shows its count and none of its Features.
    expect(layer.nodes[1]).toEqual({
      kind: "domain",
      domain: { key: domains.planning, name: "Planning", features: 2, withStateChart: 2 },
    });
    expect(layer.nodes[2]).toMatchObject({ domain: { name: "Reading" } });
    expect(layer.lines).toEqual([{ a: 0, b: 2, count: 1, kind: "page" }]);
  });

  it("opens a nested Feature domain as a layer of its own, and names what is around it", () => {
    const { map, domains } = featureMapFixture();
    const layer = domainLayer(map, domains.planning)!;

    expect(layer.ancestors.map((domain) => domain.name)).toEqual(["Growing the wiki"]);
    expect(layer.nodes.map((node) => node.kind)).toEqual(["feature", "feature"]);
    expect(layer.lines).toEqual([{ a: 0, b: 1, count: 1, kind: "state-chart" }]);
  });

  it("joins a Feature to a nested Feature domain once, however many of its Features relate", () => {
    const [parent, child] = [newFeatureDomainId(), newFeatureDomainId()];
    const shared = ["src/shared.ts"];
    const map = mapOf(
      [
        feature("outer", { domainId: parent, files: shared }),
        feature("inner one", { domainId: child, files: shared }),
        feature("inner two", { domainId: child, files: shared }),
        feature("elsewhere", { files: shared }),
      ],
      [
        { domainId: parent, name: "Parent", parentDomainId: null },
        { domainId: child, name: "Child", parentDomainId: parent },
      ],
    );
    const layer = domainLayer(map, parent)!;

    expect(layer.nodes.map((node) => node.kind)).toEqual(["feature", "domain", "outside"]);
    // outer–Child stands for two pairs. Child–elsewhere is not drawn here: it
    // is found on Child's own layer.
    expect(layer.lines).toEqual([
      { a: 0, b: 1, count: 2, kind: "source-file" },
      { a: 0, b: 2, count: 1, kind: "source-file" },
    ]);
  });

  it("draws one line for each pair that relates, as its kind, and none to a Feature that shares nothing", () => {
    const { map, features } = oneOfEach();
    const layer = domainLayer(map, NO_DOMAIN)!;
    const at = (feature: Feature) =>
      layer.nodes.findIndex((node) => node.kind === "feature" && node.feature.featureId === feature.featureId);

    expect(layer.lines).toEqual([
      { a: at(features.start), b: at(features.finish), count: 1, kind: "state-chart" },
      { a: at(features.read), b: at(features.search), count: 1, kind: "page" },
      { a: at(features.sweep), b: at(features.status), count: 1, kind: "source-file" },
    ]);
    const alone = at(features.alone);
    expect(alone).toBeGreaterThanOrEqual(0);
    expect(layer.lines.some((line) => line.a === alone || line.b === alone)).toBe(false);
  });

  it("draws a pair that relates in more than one way as one line, of its strongest kind", () => {
    const { map, domains } = featureMapFixture();

    // "Build the initial wiki" and "Plan the next batch" share a State chart and a Page.
    expect(domainLayer(map, domains.planning)!.lines).toEqual([{ a: 0, b: 1, count: 1, kind: "state-chart" }]);
  });

  it("shows the Features of no Feature domain as a layer", () => {
    const { map } = featureMapFixture();
    const layer = domainLayer(map, NO_DOMAIN)!;

    expect(layer.name).toBe("Not in a Feature domain");
    expect(layer.nodes).toEqual([expect.objectContaining({ kind: "feature", chart: null })]);
  });

  it("is null for a Feature domain the map does not hold", () => {
    expect(domainLayer(featureMapFixture().map, newFeatureDomainId())).toBeNull();
  });
});

describe("chartMarkOf", () => {
  it("says a Feature links a State chart, waits for one, or neither", () => {
    const { features } = featureMapFixture();
    const waiting = {
      ...features.read,
      stateCharts: {
        applicability: "applicable" as const,
        reason: "It moves through screens.",
        links: [{ state: "pending" as const, description: "A chart to write." }],
      },
    };

    expect(chartMarkOf(features.plan)).toBe("linked");
    expect(chartMarkOf(waiting)).toBe("waiting");
    expect(chartMarkOf(features.read)).toBe(null);
  });
});
