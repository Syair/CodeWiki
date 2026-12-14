import { describe, expect, it } from "vitest";
import { testFeature as feature, testMap as mapOf } from "@/test/feature-map";
import { featureNodeId } from "./flow";
import { newFeatureDomainId } from "./id";
import { overviewFlow, pathThrough, pathThroughBox } from "./overview";
import type { Feature } from "./schema";

/** a → b → c in one Feature domain, d → b from another, e alone there, and x → y on a path of its own. */
function chain() {
  const [one, two] = [newFeatureDomainId(), newFeatureDomainId()];
  const f = {
    a: feature("A", { domainId: one }),
    b: feature("B", { domainId: one }),
    c: feature("C", { domainId: one }),
    d: feature("D", { domainId: two }),
    e: feature("E", { domainId: two }),
    x: feature("X", { domainId: two }),
    y: feature("Y", { domainId: two }),
  };
  const to = (...targets: Feature[]) => targets.map((target) => ({ featureId: target.featureId }));
  f.a.handsOverTo = to(f.b);
  f.b.handsOverTo = to(f.c);
  f.d.handsOverTo = to(f.b);
  f.x.handsOverTo = to(f.y);
  const map = mapOf(Object.values(f), [
    { domainId: one, name: "One", parentDomainId: null },
    { domainId: two, name: "Two", parentDomainId: null },
  ]);
  return { map, f };
}

describe("overviewFlow", () => {
  it("frames each Feature domain's Features that hand over, puts the rest in one box, and draws every hand-over", () => {
    const { map } = chain();

    const flow = overviewFlow(map);

    expect(flow.frames.map((frame) => [frame.name, frame.features.map((f) => f.name), frame.alone.map((f) => f.name)])).toEqual([
      ["One", ["A", "B", "C"], []],
      ["Two", ["D", "X", "Y"], ["E"]],
    ]);
    expect(flow.arrows.map(({ handOver }) => `${handOver.from.name}>${handOver.to.name}`)).toEqual(["A>B", "B>C", "D>B", "X>Y"]);
  });
});

describe("pathThrough", () => {
  it("keeps breadth-first order through cycles and excludes shortcuts around the selected box", () => {
    const path = pathThroughBox([
      { id: "in", from: "before", to: "start" },
      { id: "one", from: "start", to: "a" },
      { id: "next", from: "a", to: "c" },
      { id: "two", from: "start", to: "b" },
      { id: "cycle", from: "c", to: "a" },
      { id: "shortcut", from: "before", to: "b" },
    ], "start");
    expect([...path.boxes]).toEqual(["start", "a", "b", "c", "before"]);
    expect([...path.arrows]).toEqual(["in", "one", "next", "two", "cycle"]);
  });

  it("lights everything a Feature leads to and everything that leads to it, at any distance", () => {
    const { map, f } = chain();
    const flow = overviewFlow(map);

    const path = pathThrough(flow, f.b.featureId);

    expect([...path.boxes].sort()).toEqual([f.a, f.b, f.c, f.d].map((x) => featureNodeId(x.featureId)).sort());
    expect(flow.arrows.filter((arrow) => path.arrows.has(arrow.id)).map(({ handOver }) => handOver.from.name)).toEqual(["A", "B", "D"]);
  });

  it("lights only the arrows on a path through the Feature, not one between two Features on either side", () => {
    const { map, f } = chain();
    const flow = overviewFlow(map);

    const path = pathThrough(flow, f.c.featureId);

    // C is reached from B, which A and D reach: all three arrows lead to C.
    expect(path.arrows.size).toBe(3);
    expect(path.boxes.has(featureNodeId(f.x.featureId))).toBe(false);
  });
});
