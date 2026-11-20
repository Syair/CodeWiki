import { describe, expect, it } from "vitest";
import { aroundRing, layoutRing, nodesOverlap, placeLabels, type RingOptions } from "./map-layout";

const node = { w: 132, h: 60 };
const gap = { w: 16, h: 18 };
const side = { node: { w: 140, h: 56 }, gap: 10, offset: 36 };

const ring = (count: number, sideCount = 0): RingOptions => ({
  count,
  node,
  gap,
  side: { ...side, count: sideCount },
});

describe("layoutRing", () => {
  it("draws the same picture for the same layer on every load", () => {
    for (const count of [0, 1, 2, 3, 8, 11, 24]) {
      expect(layoutRing(ring(count, 3))).toEqual(layoutRing(ring(count, 3)));
    }
  });

  it("keeps every two nodes apart, however many the layer has", () => {
    for (let count = 1; count <= 30; count++) {
      const { ring: points, side: column } = layoutRing(ring(count, 4));
      const nodes = [
        ...points.map((at) => ({ at, size: node })),
        ...column.map((at) => ({ at, size: side.node })),
      ];
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          expect(
            nodesOverlap(nodes[i]!.at, nodes[i]!.size, nodes[j]!.at, nodes[j]!.size),
            `${count} nodes: ${i} and ${j}`,
          ).toBe(false);
        }
      }
    }
  });

  it("keeps every node inside the drawing", () => {
    for (const count of [1, 2, 5, 11, 20]) {
      const { width, height, ring: points, side: column } = layoutRing(ring(count, 6));
      for (const [at, size] of [
        ...points.map((p) => [p, node] as const),
        ...column.map((p) => [p, side.node] as const),
      ]) {
        expect(at.x - size.w / 2).toBeGreaterThanOrEqual(0);
        expect(at.y - size.h / 2).toBeGreaterThanOrEqual(0);
        expect(at.x + size.w / 2).toBeLessThanOrEqual(width);
        expect(at.y + size.h / 2).toBeLessThanOrEqual(height);
      }
    }
  });

  it("starts at the top and goes round in the order given", () => {
    const { ring: points, width } = layoutRing(ring(4));
    const [top, right, bottom, left] = points;

    expect(top!.y).toBeLessThan(right!.y);
    expect(right!.x).toBeGreaterThan(top!.x);
    expect(bottom!.y).toBeGreaterThan(right!.y);
    expect(left!.x).toBeLessThan(top!.x);
    expect(top!.x).toBe(width / 2);
  });

  it("stands two nodes side by side and one node alone in the middle", () => {
    const two = layoutRing(ring(2));
    expect(two.ring[0]!.y).toBe(two.ring[1]!.y);
    expect(two.ring[0]!.x).toBeLessThan(two.ring[1]!.x);

    const one = layoutRing(ring(1));
    expect(one.ring).toEqual([{ x: one.width / 2, y: one.height / 2 }]);
  });

  it("grows the drawing for a layer with more nodes, and never shrinks a node", () => {
    const widths = [4, 8, 12, 16, 24].map((count) => layoutRing(ring(count)).width);
    expect(widths).toEqual([...widths].sort((a, b) => a - b));
    expect(new Set(widths).size).toBe(widths.length);
  });

  it("puts the column at the right of the ring, top to bottom", () => {
    const { ring: points, side: column } = layoutRing(ring(6, 3));
    const rightmost = Math.max(...points.map((p) => p.x + node.w / 2));

    expect(column.every((p) => p.x - side.node.w / 2 >= rightmost)).toBe(true);
    expect(column.map((p) => p.y)).toEqual([...column.map((p) => p.y)].sort((a, b) => a - b));
  });

  it("draws a column alone for a layer whose ring is empty", () => {
    const { ring: points, side: column, width } = layoutRing(ring(0, 2));

    expect(points).toEqual([]);
    expect(column).toHaveLength(2);
    expect(width).toBeLessThan(side.node.w + 20);
  });
});

describe("aroundRing", () => {
  /** How far a point is from the middle, as a share of the way to the ellipse: under 1 is inside it. */
  const share = (point: { x: number; y: number }, centre: { x: number; y: number }, radii: { rx: number; ry: number }) =>
    Math.hypot((point.x - centre.x) / radii.rx, (point.y - centre.y) / radii.ry);

  it("goes round an ellipse that clears every node of the ring, however many it has", () => {
    for (let count = 1; count <= 30; count++) {
      const { ring: points, centre, around } = layoutRing(ring(count, 2));
      for (const at of points) {
        for (const [dx, dy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const) {
          const corner = { x: at.x + (dx * node.w) / 2, y: at.y + (dy * node.h) / 2 };
          expect(share(corner, centre, around!), `${count} nodes`).toBeLessThan(1);
        }
      }
    }
  });

  it("leaves the node it starts at, follows the lane, and comes level into the node it joins", () => {
    const layout = layoutRing({ ...ring(8, 2), side: { ...side, count: 2, lines: 3 } });
    // The node on the far side of the ring from the column.
    const from = layout.ring[6]!;
    const to = layout.side[1]!;
    const { d } = aroundRing(layout, from, to, 2);

    const lane = { rx: layout.around!.rx + 10, ry: layout.around!.ry + 10 };
    expect(d).toMatch(new RegExp(`^M${from.x} ${from.y} L\\d+ \\d+ A${lane.rx} ${lane.ry} 0 0 [01] \\d+ \\d+ L${to.x} ${to.y}$`));
    // The last stretch is level: the lane is left at the height of the node it leads to.
    const [, exitY] = d!.match(/ (\d+) L\d+ \d+$/)!;
    expect(Math.abs(Number(exitY) - to.y)).toBeLessThanOrEqual(1);
    expect(aroundRing(layout, from, to, 2)).toEqual({ from, to, d });
  });

  it("takes the shorter way round: over the top from the upper half, under from the lower", () => {
    const layout = layoutRing(ring(8, 1));
    const [upperLeft, lowerLeft] = [layout.ring[7]!, layout.ring[5]!];
    expect(upperLeft.y).toBeLessThan(layout.centre.y);
    expect(lowerLeft.y).toBeGreaterThan(layout.centre.y);

    const sweep = (from: { x: number; y: number }) =>
      aroundRing(layout, from, layout.side[0]!, 0).d!.match(/ 0 0 ([01]) /)![1];
    // Clockwise on the screen over the top, the other way under the ring.
    expect(sweep(upperLeft)).toBe("1");
    expect(sweep(lowerLeft)).toBe("0");
  });

  it("keeps room in the drawing for each line that goes round", () => {
    const widths = [1, 2, 6].map((lines) => layoutRing({ ...ring(8, 2), side: { ...side, count: 2, lines } }).width);
    expect(widths[1]! - widths[0]!).toBe(10);
    expect(widths[2]! - widths[1]!).toBe(40);
  });

  it("is a straight line on a layer with no column, which has nothing to go round", () => {
    const layout = layoutRing(ring(5));
    expect(layout.around).toBeNull();
    expect(aroundRing(layout, layout.ring[0]!, layout.ring[2]!, 0)).toEqual({
      from: layout.ring[0],
      to: layout.ring[2],
    });
  });
});

describe("placeLabels", () => {
  const label = { w: 22, h: 20 };

  it("puts a label on its line, off every node and off the labels before it", () => {
    const { ring: points } = layoutRing({ count: 8, node: { w: 176, h: 68 }, gap: { w: 44, h: 36 } });
    const nodes = points.map((at) => ({ at, size: { w: 176, h: 68 } }));
    // Four lines through the middle of the ring: their midpoints all coincide.
    const lines = [0, 1, 2, 3].map((i) => ({ from: points[i]!, to: points[i + 4]! }));
    const labels = placeLabels(lines, nodes, label);

    expect(new Set(labels.map((p) => `${p.x} ${p.y}`)).size).toBe(4);
    for (const [i, at] of labels.entries()) {
      for (const other of nodes) expect(nodesOverlap(at, label, other.at, other.size)).toBe(false);
      for (const before of labels.slice(0, i)) expect(nodesOverlap(at, label, before, label)).toBe(false);
    }
    expect(placeLabels(lines, nodes, label)).toEqual(labels);
  });
});
