import { describe, expect, it } from "vitest";
import { summarizePlanningQueue } from "./planning-queue";

describe("summarizePlanningQueue", () => {
  it("reports exhausted slices separately from the live gap total", () => {
    const summary = summarizePlanningQueue({
      entries: [],
      eligibleSliceIds: ["area:a", "area:b"],
      liveGapFiles: ["src/a.ts", "src/b.ts"],
      exhaustedSliceIds: ["area:a", "area:missing"],
    });

    expect(summary.exhaustedSlices).toBe(1);
    expect(summary.remainingLiveGaps).toBe(2);
  });
});
