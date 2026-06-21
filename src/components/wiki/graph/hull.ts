/**
 * Convex hull + padding for the Louvain community hulls (COD-13, ADR-0017).
 *
 * Pure geometry over screen-space points so it's unit-testable independently of
 * sigma/WebGL — the canvas overlay just feeds it viewport coordinates and
 * strokes/fills the returned polygon.
 */

export type Point = { x: number; y: number };

/** Cross product of OA×OB for turn direction (>0 left turn). */
function cross(o: Point, a: Point, b: Point): number {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

/**
 * Convex hull (Andrew's monotone chain), counter-clockwise, no repeated last
 * point. Degenerate inputs are returned as-is: 0–2 points have no polygon, and
 * fully collinear points collapse to their extremes.
 */
export function convexHull(points: Point[]): Point[] {
  if (points.length < 3) return [...points];
  const pts = [...points].sort((p, q) => p.x - q.x || p.y - q.y);

  const lower: Point[] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0)
      lower.pop();
    lower.push(p);
  }
  const upper: Point[] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0)
      upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  const hull = lower.concat(upper);
  // All-collinear inputs collapse to 2 unique extremes — not a polygon.
  return hull.length >= 3 ? hull : [...new Set(hull)];
}

/**
 * Push each hull vertex outward from the centroid by `pad` pixels, so the
 * filled region sits *around* the nodes rather than clipping them. A 1–2 point
 * "hull" has no centroid polygon, so callers draw a padded circle instead.
 */
export function padHull(hull: Point[], pad: number): Point[] {
  if (hull.length < 3) return hull;
  const cx = hull.reduce((s, p) => s + p.x, 0) / hull.length;
  const cy = hull.reduce((s, p) => s + p.y, 0) / hull.length;
  return hull.map((p) => {
    const dx = p.x - cx;
    const dy = p.y - cy;
    const len = Math.hypot(dx, dy) || 1;
    return { x: p.x + (dx / len) * pad, y: p.y + (dy / len) * pad };
  });
}

/** Centroid of a point cloud (for the 1–2 node circle fallback). */
export function centroid(points: Point[]): Point {
  const n = points.length || 1;
  return {
    x: points.reduce((s, p) => s + p.x, 0) / n,
    y: points.reduce((s, p) => s + p.y, 0) / n,
  };
}
