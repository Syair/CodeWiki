import ELK from "elkjs/lib/elk.bundled.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { layoutFlow, layoutGroupedFlow, type FlowLayoutInput } from "./flow-layout";

function diagram(id: string): FlowLayoutInput {
  return {
    boxes: [{ id, width: 80, height: 40 }, { id: "end", width: 80, height: 40 }],
    arrows: [{ id: "edge", from: id, to: "end", label: { text: "Start", width: 40, height: 14 } }],
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("flow geometry", () => {
  it("shares one ELK run for equal inputs while keeping each caller's geometry private", async () => {
    const layout = vi.spyOn(ELK.prototype, "layout");
    const [first, second] = await Promise.all([layoutFlow(diagram("a")), layoutFlow(diagram("a"))]);
    expect(layout).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    first.boxes.a!.x = -1;
    first.arrows.edge!.points[0]!.x = -1;
    first.arrows.edge!.label!.y = -1;
    expect(second).not.toEqual(first);
    expect(await layoutFlow(diagram("a"))).toEqual(second);
    expect(layout).toHaveBeenCalledTimes(1);
  });

  it("includes order, dimensions, arrow labels, direction and grouping in the input", async () => {
    const layout = vi.spyOn(ELK.prototype, "layout");
    const input = diagram("start");
    await layoutFlow(input);
    input.boxes.reverse();
    await layoutFlow(input);
    input.boxes[0]!.width = 120;
    expect((await layoutFlow(input)).boxes.end!.width).toBe(120);
    input.arrows[0]!.label!.width = 60;
    expect((await layoutFlow(input)).arrows.edge!.label!.width).toBe(60);
    input.arrows[0]!.from = "end";
    input.arrows[0]!.to = "start";
    await layoutFlow(input);
    const group = { id: "group", boxes: input.boxes, padding: 5, titleHeight: 20, minWidth: 180 };
    const grouped = { groups: [group], arrows: input.arrows };
    const framed = await layoutGroupedFlow(grouped);
    expect(framed.boxes).toHaveProperty("group");
    expect(await layoutGroupedFlow(grouped)).toEqual(framed);
    group.titleHeight = 32;
    await layoutGroupedFlow(grouped);
    expect(layout).toHaveBeenCalledTimes(7);
  });

  it("retries a failed layout and keeps loose boxes outside the graph", async () => {
    const layout = vi.spyOn(ELK.prototype, "layout").mockRejectedValueOnce(new Error("ELK failed"));
    const input = diagram("retry");
    await expect(layoutFlow(input)).rejects.toThrow("ELK failed");
    await layoutFlow(input);
    input.boxes.push({ id: "loose", width: 40, height: 30 });
    expect((await layoutFlow(input)).boxes).toHaveProperty("loose");
    expect(layout).toHaveBeenCalledTimes(2);
  });
});
