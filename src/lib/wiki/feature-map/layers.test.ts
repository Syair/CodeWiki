import { describe, expect, it } from "vitest";
import { newPageId } from "@/lib/wiki/page/id";
import { featureMapFixture, testFeature as feature, testMap as mapOf } from "@/test/feature-map";
import { newFeatureDomainId } from "./id";
import { appLayer, chartMarkOf, domainLayer, mapOrientation, NO_DOMAIN } from "./layers";
import type { LinkState, LinkStates } from "./link-states";

/**
 * One Feature domain whose Features share in every way: a State chart and a
 * Page shared by the same two, a Page and a file shared by the same three, a
 * Page two of them share with a Feature of another Feature domain, a file
 * shared by two, and one Feature that shares nothing.
 */
function ties() {
  const [home, away] = [newFeatureDomainId(), newFeatureDomainId()];
  const [owner, p, q, r] = [newPageId(), newPageId(), newPageId(), newPageId()];
  const chart = { ownerPageId: owner, chartId: "one-task" };
  const page = (pageId: typeof p) => ({ state: "linked" as const, pageId });
  const features = {
    a: feature("a", { domainId: home, charts: [chart], pages: [page(p), page(r)], files: ["src/a.ts", "src/f1.ts"] }),
    b: feature("b", { domainId: home, charts: [chart], pages: [page(p), page(r), page(q)], files: ["src/f1.ts"] }),
    c: feature("c", { domainId: home, pages: [page(r), page(q)], files: ["src/f1.ts", "src/f2.ts"] }),
    x: feature("x", { domainId: away, pages: [page(q)] }),
    d: feature("d", { domainId: home }),
    e: feature("e", { domainId: home, files: ["src/f2.ts"] }),
  };
  const map = mapOf(Object.values(features), [
    { domainId: home, name: "Home", parentDomainId: null },
    { domainId: away, name: "Away", parentDomainId: null },
  ]);
  return { map, features, home, away, chart, p, q, r };
}

describe("appLayer", () => {
  it("shows the top-level Feature domains, then the Features of none, each with all its Features at any depth", () => {
    const { map } = featureMapFixture();

    expect(appLayer(map).domains).toEqual([
      expect.objectContaining({ name: "Growing the wiki", features: 3, withStateChart: 2, relationsInside: 1 }),
      expect.objectContaining({ name: "Reading", features: 1, withStateChart: 0, relationsInside: 0 }),
      expect.objectContaining({ key: NO_DOMAIN, name: "Not in a Feature domain", features: 1 }),
    ]);
  });

  it("names the Features with the most relations first, then every other Feature in the map's order", () => {
    const { map } = ties();
    const [home] = appLayer(map).domains;

    // c relates to four Features, b to three, a to two, e to one and d to none.
    expect(home!.peek).toEqual(["c", "b", "a"]);
    expect(home!.rest).toEqual(["d", "e"]);
  });

  it("keeps the map's order among Features with as many relations", () => {
    const { map } = featureMapFixture();
    const [growing, reading, none] = appLayer(map).domains;

    expect(growing!.peek).toEqual(["Build the initial wiki", "Plan the next batch", "Regenerate a Page"]);
    expect(growing!.rest).toEqual([]);
    expect(reading!.peek).toEqual(["Read a Page"]);
    expect(none!.peek).toEqual(["Check freshness from a terminal"]);
  });

  it("names the Feature domains each one relates to, with how many pairs and the strongest kind", () => {
    const { map, home, away } = ties();
    const [homeCard, awayCard] = appLayer(map).domains;

    expect(homeCard!.neighbours).toEqual([{ key: away, name: "Away", pairs: 2, kind: "page" }]);
    expect(awayCard!.neighbours).toEqual([{ key: home, name: "Home", pairs: 2, kind: "page" }]);
    expect(homeCard!.relationsInside).toBe(4);

    const fixture = appLayer(featureMapFixture().map).domains;
    expect(fixture.map((domain) => domain.neighbours.map((n) => `${n.name} ${n.pairs} ${n.kind}`))).toEqual([
      ["Reading 1 page"],
      ["Growing the wiki 1 page"],
      [],
    ]);
  });

  it("has no place for the Features of none when every Feature is grouped", () => {
    const domainId = newFeatureDomainId();
    const map = mapOf([feature("only", { domainId })], [{ domainId, name: "All of it", parentDomainId: null }]);

    expect(appLayer(map).domains.map((domain) => domain.name)).toEqual(["All of it"]);
    expect(domainLayer(map, NO_DOMAIN)).toBeNull();
  });
});

describe("mapOrientation", () => {
  it("counts the Features that relate and those that do not, and names the Feature domains none of whose Features relate", () => {
    const quiet = newFeatureDomainId();
    const { map } = ties();
    const withQuiet = mapOf(
      [...map.features, feature("lonely", { domainId: quiet }), feature("stray")],
      [...map.featureDomains, { domainId: quiet, name: "Quiet", parentDomainId: null }],
    );

    expect(mapOrientation(map)).toEqual({ related: 5, alone: 1, quietDomains: [] });
    // The Features of none are no Feature domain, and are never named as one.
    expect(mapOrientation(withQuiet)).toEqual({ related: 5, alone: 3, quietDomains: ["Quiet"] });
  });
});

describe("domainLayer", () => {
  it("opens a Feature domain as its own Features, with its nested Feature domains as cards", () => {
    const { map, domains, features } = featureMapFixture();
    const layer = domainLayer(map, domains.growing)!;

    expect(layer).toMatchObject({ name: "Growing the wiki", ancestors: [], root: domains.growing });
    expect(layer.features.map(({ feature }) => feature.name)).toEqual(["Regenerate a Page"]);
    expect(layer.children).toEqual([
      expect.objectContaining({ key: domains.planning, name: "Planning", features: 2, withStateChart: 2 }),
    ]);
    expect(layer.outside).toEqual([
      { feature: features.read, domain: expect.objectContaining({ name: "Reading" }), with: [features.regenerate], kind: "page" },
    ]);
    // Its counts are its card's: over its Features at any depth.
    const [card] = appLayer(map).domains;
    expect(layer).toMatchObject({ count: card!.features, withStateChart: card!.withStateChart, relationsInside: card!.relationsInside });
    expect(layer).toMatchObject({ count: 3, withStateChart: 2, relationsInside: 1 });
  });

  it("never calls a Feature of a nested Feature domain one of another Feature domain", () => {
    const [outer, inner] = [newFeatureDomainId(), newFeatureDomainId()];
    const shared = newPageId();
    const linked = { state: "linked" as const, pageId: shared };
    const parentOwn = feature("own", { domainId: outer, pages: [linked] });
    const nested = feature("nested", { domainId: inner, pages: [linked] });
    const map = mapOf(
      [parentOwn, nested],
      [
        { domainId: outer, name: "Outer", parentDomainId: null },
        { domainId: inner, name: "Inner", parentDomainId: outer },
      ],
    );
    const layer = domainLayer(map, outer)!;

    expect(layer.outside).toEqual([]);
    expect(layer).toMatchObject({ count: 2, relationsInside: 1 });
    expect(appLayer(map).domains[0]).toMatchObject({ features: 2, relationsInside: 1 });
    // The relation is still the Feature's own: its card counts it.
    expect(layer.features.map(({ related }) => related)).toEqual([1]);
  });

  it("opens a nested Feature domain under the card of the outermost Feature domain around it", () => {
    const { map, domains } = featureMapFixture();
    const layer = domainLayer(map, domains.planning)!;

    expect(layer.ancestors.map((domain) => domain.name)).toEqual(["Growing the wiki"]);
    expect(layer.root).toBe(domains.growing);
    expect(layer.features.map(({ chart }) => chart)).toEqual(["linked", "linked"]);
    expect(layer.relationsInside).toBe(1);
  });

  it("gives each Feature every Feature related to it, with the strongest kind and every reason", () => {
    const { map, features, home, chart, p, r } = ties();
    const layer = domainLayer(map, home)!;

    expect(layer.relatedOf[features.a.featureId]).toEqual([
      {
        featureId: features.b.featureId,
        kind: "state-chart",
        reasons: [
          { kind: "state-chart", ...chart },
          { kind: "page", pageId: p },
          { kind: "page", pageId: r },
          { kind: "source-file", path: "src/f1.ts" },
        ],
      },
      { featureId: features.c.featureId, kind: "page", reasons: [{ kind: "page", pageId: r }, { kind: "source-file", path: "src/f1.ts" }] },
    ]);
    expect(layer.relatedOf[features.d.featureId]).toEqual([]);
    expect(layer.features.map(({ feature, related, pages }) => `${feature.name} ${related} ${pages}`)).toEqual([
      "a 2 2",
      "b 3 3",
      "c 4 2",
      "d 0 0",
      "e 1 0",
    ]);
  });

  it("groups the Features from outside by Feature, each with the Features here it relates to", () => {
    const { map, features, home, away } = ties();
    const layer = domainLayer(map, home)!;

    expect(layer.outside).toEqual([
      {
        feature: features.x,
        domain: expect.objectContaining({ domainId: away }),
        with: [features.b, features.c],
        kind: "page",
      },
    ]);
    expect(layer.neighbours).toEqual([{ key: away, name: "Away", pairs: 2, kind: "page" }]);
  });

  it("merges what exactly the same Features share into one tie, and orders the ties strongest first, then larger first", () => {
    const { map, features, home, chart, p, q, r } = ties();
    const layer = domainLayer(map, home)!;
    const { a, b, c, e, x } = features;

    expect(layer.ties).toEqual([
      {
        kind: "state-chart",
        reasons: [{ kind: "state-chart", ...chart }, { kind: "page", pageId: p }],
        featureIds: [a.featureId, b.featureId],
        others: [],
      },
      {
        kind: "page",
        reasons: [{ kind: "page", pageId: r }, { kind: "source-file", path: "src/f1.ts" }],
        featureIds: [a.featureId, b.featureId, c.featureId],
        others: [],
      },
      {
        kind: "page",
        reasons: [{ kind: "page", pageId: q }],
        featureIds: [b.featureId, c.featureId],
        others: [{ feature: x, domain: expect.objectContaining({ name: "Away" }) }],
      },
      {
        kind: "source-file",
        reasons: [{ kind: "source-file", path: "src/f2.ts" }],
        featureIds: [c.featureId, e.featureId],
        others: [],
      },
    ]);
    expect(domainLayer(map, home)).toEqual(layer);
  });

  it("names the Features that relate to nothing, in the map's order", () => {
    const { map, features, home } = ties();
    expect(domainLayer(map, home)!.alone).toEqual([features.d.featureId]);
  });

  it("opens the Features of no Feature domain as a Feature domain of their own", () => {
    const { map, features } = featureMapFixture();
    const layer = domainLayer(map, NO_DOMAIN)!;

    expect(layer).toMatchObject({ key: NO_DOMAIN, name: "Not in a Feature domain", root: NO_DOMAIN, ancestors: [] });
    expect(layer.features).toEqual([
      { feature: features.stray, chart: null, pages: 0, repair: { needsRepair: 0, missing: 0 }, related: 0 },
    ]);
    expect(layer.alone).toEqual([features.stray.featureId]);
    expect(layer.ties).toEqual([]);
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

describe("each level read with links that lead nowhere now", () => {
  const { map, domains, pages, features } = featureMapFixture();
  /** The wiki after a merge folded the chart's owner and the plan Page into successors. */
  const states: LinkStates = {
    page: (pageId): LinkState => (pageId === pages.plan ? "needs-repair" : pageId === pages.deleted ? "missing" : "live"),
    chart: (): LinkState => "missing",
  };

  it("counts only the links that lead somewhere, and names the others on the card", () => {
    const planning = domainLayer(map, domains.planning, states)!;
    const plan = planning.features.find((item) => item.feature.featureId === features.plan.featureId)!;
    const build = planning.features.find((item) => item.feature.featureId === features.build.featureId)!;

    // Its chart link reads Missing and its other chart link is pending: the chart waits, it is not linked.
    expect(plan).toMatchObject({ chart: "waiting", pages: 0, repair: { needsRepair: 1, missing: 2 } });
    expect(build).toMatchObject({ chart: null, pages: 0, repair: { needsRepair: 1, missing: 1 } });
    expect(planning.withStateChart).toBe(0);
    expect(chartMarkOf(features.build, states)).toBeNull();
    expect(chartMarkOf(features.build)).toBe("linked");
  });

  it("relates two Features through a Page or State chart only while it leads somewhere", () => {
    const planning = domainLayer(map, domains.planning, states)!;
    expect(planning.relatedOf[features.plan.featureId]).toEqual([]);
    expect(planning.ties).toEqual([]);
    expect(domainLayer(map, domains.planning)!.relatedOf[features.plan.featureId]).toEqual([
      expect.objectContaining({ featureId: features.build.featureId, kind: "state-chart" }),
    ]);
    expect(appLayer(map, states).domains.every((domain) => domain.withStateChart === 0)).toBe(true);
    expect(mapOrientation(map, states).related).toBeLessThan(mapOrientation(map).related);
  });
});
