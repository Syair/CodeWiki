import { describe, expect, it } from "vitest";
import { testFeature as feature, testMap as mapOf } from "@/test/feature-map";
import { appFlow, domainFlow, domainNodeId, featureNodeId, handOversOf } from "./flow";
import { newFeatureDomainId } from "./id";
import type { Feature } from "./schema";

/**
 * Three Feature domains: setup hands over into reading twice and once into
 * growing; reading hands over inside itself and back to setup; growing has a
 * Feature with no hand-over, and a hand-over to another project.
 */
function threeDomains() {
  const [setup, reading, growing] = [newFeatureDomainId(), newFeatureDomainId(), newFeatureDomainId()];
  const f = {
    register: feature("Register a project", { domainId: setup }),
    pick: feature("Pick an Agent", { domainId: setup }),
    browse: feature("Browse the map", { domainId: reading }),
    search: feature("Search the wiki", { domainId: reading }),
    plan: feature("Plan Pages", { domainId: growing }),
    quiet: feature("Quiet Feature", { domainId: growing }),
  };
  const to = (...targets: Feature[]) => targets.map((target) => ({ featureId: target.featureId }));
  f.register.handsOverTo = to(f.browse, f.plan);
  f.pick.handsOverTo = to(f.search);
  f.browse.handsOverTo = to(f.search, f.register);
  f.plan.handsOverTo = [{ projectId: "01M7PK86KVDGX0ZMQ0XSJ84VEN", featureId: f.quiet.featureId, unverified: true }] as Feature["handsOverTo"];
  const map = mapOf(Object.values(f), [
    { domainId: setup, name: "Setup", parentDomainId: null },
    { domainId: reading, name: "Reading", parentDomainId: null },
    { domainId: growing, name: "Growing", parentDomainId: null },
  ]);
  return { map, f, domains: { setup, reading, growing } };
}

describe("handOversOf", () => {
  it("lists every hand-over between two Features of the map, and none to another project", () => {
    const { map } = threeDomains();

    expect(handOversOf(map).map(({ from, to }) => `${from.name} > ${to.name}`)).toEqual([
      "Register a project > Browse the map",
      "Register a project > Plan Pages",
      "Pick an Agent > Search the wiki",
      "Browse the map > Search the wiki",
      "Browse the map > Register a project",
    ]);
  });
});

describe("appFlow", () => {
  it("draws one arrow per direction between two Feature domains, carrying every hand-over it stands for", () => {
    const { map, domains } = threeDomains();

    const flow = appFlow(map);

    expect(flow.domains.map((d) => [d.name, d.features, d.handOversInside])).toEqual([
      ["Setup", 2, 0],
      ["Reading", 2, 1],
      ["Growing", 2, 0],
    ]);
    expect(flow.arrows.map((a) => [a.from, a.to, a.handOvers.map((pair) => pair.to.name)])).toEqual([
      [domains.setup, domains.reading, ["Browse the map", "Search the wiki"]],
      [domains.setup, domains.growing, ["Plan Pages"]],
      [domains.reading, domains.setup, ["Register a project"]],
    ]);
  });

  it("still lists a Feature domain no hand-over crosses", () => {
    const quiet = newFeatureDomainId();
    const map = mapOf([feature("Alone", { domainId: quiet })], [{ domainId: quiet, name: "Quiet", parentDomainId: null }]);

    expect(appFlow(map)).toEqual({
      domains: [{ key: quiet, name: "Quiet", features: 1, handOversInside: 0, withStateChart: 0 }],
      arrows: [],
    });
  });
});

describe("domainFlow", () => {
  it("draws the hand-overs inside one Feature domain, and those that cross it to the other domain's box", () => {
    const { map, f, domains } = threeDomains();

    const flow = domainFlow(map, domains.reading)!;

    expect(flow.features.map((feature) => feature.name)).toEqual(["Browse the map", "Search the wiki"]);
    expect(flow.alone).toEqual([]);
    expect(flow.others).toEqual([{ key: domains.setup, name: "Setup" }]);
    expect(flow.arrows.map((a) => [a.from, a.to, a.handOvers.length, a.crosses])).toEqual([
      [domainNodeId(domains.setup), featureNodeId(f.browse.featureId), 1, true],
      [domainNodeId(domains.setup), featureNodeId(f.search.featureId), 1, true],
      [featureNodeId(f.browse.featureId), featureNodeId(f.search.featureId), 1, false],
      [featureNodeId(f.browse.featureId), domainNodeId(domains.setup), 1, true],
    ]);
  });

  it("lists a Feature with no hand-over in this map apart, one to another project included", () => {
    const { map, domains } = threeDomains();

    const flow = domainFlow(map, domains.growing)!;

    expect(flow.features.map((feature) => feature.name)).toEqual(["Plan Pages"]);
    expect(flow.alone.map((feature) => feature.name)).toEqual(["Quiet Feature"]);
    expect(flow.arrows).toHaveLength(1);
  });

  it("shares one arrow among hand-overs that join the same two boxes the same way", () => {
    const [here, there] = [newFeatureDomainId(), newFeatureDomainId()];
    const start = feature("Start", { domainId: here });
    const [one, two] = [feature("One", { domainId: there }), feature("Two", { domainId: there })];
    start.handsOverTo = [{ featureId: one.featureId }, { featureId: two.featureId }];
    const map = mapOf([start, one, two], [
      { domainId: here, name: "Here", parentDomainId: null },
      { domainId: there, name: "There", parentDomainId: null },
    ]);

    const flow = domainFlow(map, here)!;

    expect(flow.arrows).toHaveLength(1);
    expect(flow.arrows[0]!.handOvers.map((pair) => pair.to.name)).toEqual(["One", "Two"]);
  });

  it("is null for a Feature domain the map does not hold", () => {
    const { map } = threeDomains();

    expect(domainFlow(map, newFeatureDomainId())).toBeNull();
  });
});
