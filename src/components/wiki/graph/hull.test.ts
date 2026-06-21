import { describe, it, expect } from "vitest";
import { convexHull, padHull, centroid, type Point } from "./hull";

describe("convexHull", () => {
  it("returns the 4 corners of a square, dropping interior points", () => {
    const pts: Point[] = [
      { x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 4 }, { x: 0, y: 4 },
      { x: 2, y: 2 }, // interior — must be dropped
    ];
    const hull = convexHull(pts);
    expect(hull).toHaveLength(4);
    expect(new Set(hull.map((p) => `${p.x},${p.y}`))).toEqual(
      new Set(["0,0", "4,0", "4,4", "0,4"]),
    );
  });

  it("passes through degenerate inputs (0–2 points)", () => {
    expect(convexHull([])).toEqual([]);
    expect(convexHull([{ x: 1, y: 1 }])).toEqual([{ x: 1, y: 1 }]);
    expect(convexHull([{ x: 0, y: 0 }, { x: 1, y: 1 }])).toHaveLength(2);
  });

  it("collapses collinear points to extremes (no polygon)", () => {
    const hull = convexHull([{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 2 }]);
    expect(hull.length).toBeLessThan(3);
  });
});

describe("padHull", () => {
  it("pushes vertices outward from the centroid", () => {
    const square: Point[] = [
      { x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 4 }, { x: 0, y: 4 },
    ];
    const padded = padHull(square, 10);
    const c = centroid(square);
    for (let i = 0; i < square.length; i++) {
      const before = Math.hypot(square[i].x - c.x, square[i].y - c.y);
      const after = Math.hypot(padded[i].x - c.x, padded[i].y - c.y);
      expect(after).toBeGreaterThan(before);
    }
  });

  it("leaves a sub-triangle hull untouched", () => {
    const two: Point[] = [{ x: 0, y: 0 }, { x: 1, y: 0 }];
    expect(padHull(two, 5)).toEqual(two);
  });
});
