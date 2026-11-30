import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { domainNodeId } from "@/lib/wiki/feature-map/flow";
import { FeatureMapSchema } from "@/lib/wiki/feature-map/schema";
import type { Rect } from "@/lib/util/flow-layout";
import { arrowLabel, layOutFeatureMapFlows, wrappedLines } from "./feature-map-flow";

/** The map this repository commits: real names, real hand-overs. */
async function committedMap() {
  const text = await readFile(join(process.cwd(), ".codewiki", "feature-map.json"), "utf8");
  return FeatureMapSchema.parse(JSON.parse(text));
}

const overlap = (a: Rect, b: Rect) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

describe("layOutFeatureMapFlows", () => {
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
