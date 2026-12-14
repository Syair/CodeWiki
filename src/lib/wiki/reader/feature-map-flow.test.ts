import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { domainNodeId, featureNodeId } from "@/lib/wiki/feature-map/flow";
import { aloneNodeId, frameNodeId } from "@/lib/wiki/feature-map/overview";
import { FeatureMapSchema } from "@/lib/wiki/feature-map/schema";
import { featureMapFixture } from "@/test/feature-map";
import { routeBetween, type Rect } from "@/lib/util/flow-layout";
import { arrowLabel, FLOW_TYPE, layOutFeatureMapFlows, wrappedLines } from "./feature-map-flow";

/** The map this repository commits: real names, real hand-overs. */
async function committedMap() {
  const text = await readFile(join(process.cwd(), ".codewiki", "feature-map.json"), "utf8");
  return FeatureMapSchema.parse(JSON.parse(text));
}

const overlap = (a: Rect, b: Rect) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

describe("layOutFeatureMapFlows", () => {
  it("keeps nested membership, ungrouped Features and current chart status across repeated layouts", async () => {
    const { map, domains, features } = featureMapFixture();
    const live = await layOutFeatureMapFlows(map);
    const missing = await layOutFeatureMapFlows(map, { page: () => "live", chart: () => "missing" });
    expect(live.app.flow.domains[0]!.withStateChart).toBe(2);
    expect(missing.app.flow.domains[0]!.withStateChart).toBe(0);
    expect(missing.domains.none!.flow.alone[0]!.featureId).toBe(features.stray.featureId);
    const nested = missing.domains[domains.planning]!.flow;
    expect(nested.ancestors.map((domain) => domain.domainId)).toEqual([domains.growing]);
    expect(nested.alone.map((feature) => [feature.featureId, feature.chart])).toEqual([
      [features.build.featureId, null], [features.plan.featureId, "waiting"],
    ]);
    expect(missing.domains[domains.growing]!.flow.alone.map((feature) => feature.featureId)).toEqual([
      features.build.featureId, features.plan.featureId, features.regenerate.featureId,
    ]);
  });

  it("shares a gap in both directions without counting arrows through a different gap", async () => {
    const { map, features } = featureMapFixture();
    const read = map.features.find((f) => f.featureId === features.read.featureId)!;
    const plan = map.features.find((f) => f.featureId === features.plan.featureId)!;
    read.handsOverTo.push({ featureId: plan.featureId }, { featureId: features.stray.featureId });
    plan.handsOverTo.push({ featureId: read.featureId });
    const { flow, layout } = (await layOutFeatureMapFlows(map)).overview;
    const offset = FLOW_TYPE.frame.laneGap / 2;
    expect(flow.arrows).toHaveLength(3);
    const lanes = [-offset, 0, offset];
    for (const [index, { id, from, to }] of flow.arrows.entries()) {
      expect(layout.arrows[id]!.points).toEqual(routeBetween(layout.boxes[from]!, layout.boxes[to]!, lanes[index]!));
    }
  });

  it("uses the edge box for one label and keeps a shared box's labels on their own arrows", async () => {
    const { map, domains, features } = featureMapFixture();
    const plan = map.features.find((feature) => feature.featureId === features.plan.featureId)!;
    const read = map.features.find((feature) => feature.featureId === features.read.featureId)!;
    plan.handsOverTo.push({ featureId: read.featureId });
    const edge = domainNodeId(domains.reading);
    const single = (await layOutFeatureMapFlows(map)).domains[domains.growing]!;
    const arrow = single.flow.arrows[0]!;
    expect(single.boxLabels[edge]).toBe(arrow.id);
    expect(single.labels[arrow.id]).toBe(read.name);
    expect(single.layout.arrows[arrow.id]!.label).toBeNull();

    read.handsOverTo.push({ featureId: features.regenerate.featureId });
    const shared = (await layOutFeatureMapFlows(map)).domains[domains.growing]!;
    expect(shared.boxLabels).not.toHaveProperty(edge);
    expect(shared.flow.arrows).toHaveLength(2);
    for (const { id } of shared.flow.arrows) {
      expect(shared.labels[id]).toBe(read.name);
      expect(shared.layout.arrows[id]!.label).not.toBeNull();
    }
    expect(single.layout.boxes[edge]!.height).toBeGreaterThan(shared.layout.boxes[edge]!.height);
  });

  it("lays out every level of the committed map with no two boxes on top of each other", async () => {
    const map = await committedMap();

    const flows = await layOutFeatureMapFlows(map);

    const levels = [flows.app, ...Object.values(flows.domains)];
    expect(Object.keys(flows.domains)).toHaveLength(map.featureDomains.length + (map.features.some((f) => !f.domainId) ? 1 : 0));
    for (const { layout } of levels) {
      const boxes = Object.values(layout.boxes);
      for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) expect(overlap(boxes[i]!, boxes[j]!)).toBe(false);
      }
      for (const arrow of Object.values(layout.arrows)) {
        expect(arrow.points.length).toBeGreaterThanOrEqual(2);
        // A label ELK could not place is left at the origin, over the first box.
        if (arrow.label) expect(arrow.label.x + arrow.label.y).toBeGreaterThan(0);
      }
    }
    expect(Object.keys(flows.app.layout.boxes).sort()).toEqual(
      flows.app.flow.domains.map((domain) => domainNodeId(domain.key)).sort(),
    );
  });

  it("lays out the overview as frames apart from each other, each holding its own boxes", async () => {
    const map = await committedMap();

    const { flow, layout } = (await layOutFeatureMapFlows(map)).overview;

    const frames = flow.frames.map((frame) => layout.boxes[frameNodeId(frame.key)]!);
    for (let i = 0; i < frames.length; i++) {
      for (let j = i + 1; j < frames.length; j++) expect(overlap(frames[i]!, frames[j]!)).toBe(false);
    }
    const within = (box: Rect, frame: Rect) =>
      box.x >= frame.x && box.y >= frame.y && box.x + box.width <= frame.x + frame.width && box.y + box.height <= frame.y + frame.height;
    for (const [index, frame] of flow.frames.entries()) {
      const inner = [
        ...frame.features.map((feature) => featureNodeId(feature.featureId)),
        ...(frame.alone.length > 0 ? [aloneNodeId(frame.key)] : []),
      ];
      for (const id of inner) expect(within(layout.boxes[id]!, frames[index]!)).toBe(true);
    }
    expect(flow.arrows.length).toBeGreaterThan(0);
    for (const arrow of flow.arrows) expect(layout.arrows[arrow.id]!.points.length).toBeGreaterThanOrEqual(2);
  });

  it("lays out the same map the same way twice", async () => {
    const map = await committedMap();

    const [first, second] = [await layOutFeatureMapFlows(map), await layOutFeatureMapFlows(map)];

    expect(second).toEqual(first);
  });
});

describe("the words of a box and an arrow", () => {
  it("wraps a name word by word", () => {
    expect(wrappedLines("Browse the Feature map", 10)).toBe(3);
    expect(wrappedLines("Short", 10)).toBe(1);
  });

  it("cuts a long label and says how many more it stands for", () => {
    expect(arrowLabel("See what the wiki documents and the ranked Gap list", 2)).toBe("See what the wiki do… +2");
    expect(arrowLabel("Browse", 0)).toBe("Browse");
  });
});
