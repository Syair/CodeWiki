/**
 * Where the nodes of one layer of the drawn Feature map stand.
 *
 * The layout is a function of how many nodes a layer has and of nothing
 * else: no measurement, no clock, no random start. The nodes go round an
 * ellipse in the map's order, the first at the top, so two loads of one map
 * draw the same picture and a reader finds a node where it was. The ellipse
 * is the smallest one, in steps, on which no two nodes touch; a layer with
 * many nodes gets a larger drawing, never smaller text.
 *
 * A line between two nodes of the ring bows towards the middle of it
 * ({@link bowTowards}). A straight one would run under the corner of the
 * node between two near neighbours; bowed, it leaves the ring's edge to the
 * nodes.
 */

export type Size = { w: number; h: number };
/** The centre of a node, in pixels from the top left of the drawing. */
export type Point = { x: number; y: number };

export type RingLayout = {
  width: number;
  height: number;
  /** The middle of the ring: what a line between two of its nodes bows towards. */
  centre: Point;
  /** One point for each node on the ring, in the order given. */
  ring: Point[];
  /** One point for each node of the column at the side, top to bottom. */
  side: Point[];
};

export type RingOptions = {
  count: number;
  node: Size;
  /** The least space between two nodes, across and down. */
  gap: Size;
  /**
   * A column of nodes at the right of the ring: how many, how large, how far
   * from the ring, and the room to keep above the first one for a heading.
   */
  side?: { count: number; node: Size; gap: number; offset: number; heading?: number };
};

/** Room around the drawing for a focus ring, which is drawn outside its node. */
const MARGIN = 4;
const STEP = 4;
/** An ellipse never taller than it is wide: the view is a landscape. */
const TALLEST = 1;
/** Nor flatter than this, so the lines across it stay apart. */
const FLATTEST = 0.42;

/**
 * The radii of the smallest ellipse on which `count` nodes, spread evenly
 * from the top, keep `need` between their centres across or down.
 */
function fitEllipse(count: number, need: Size): { rx: number; ry: number; unit: Point[] } {
  // Two nodes stand side by side; a ring of them starts at the top.
  const start = count === 2 ? Math.PI : -Math.PI / 2;
  const unit = Array.from({ length: count }, (_, i) => {
    const angle = start + (i * 2 * Math.PI) / count;
    return { x: Math.cos(angle), y: Math.sin(angle) };
  });
  if (count < 2) return { rx: 0, ry: 0, unit };

  for (let rx = Math.ceil(need.w / 2 / STEP) * STEP; ; rx += STEP) {
    // The least `ry` that clears every pair this `rx` does not already clear.
    let ry = 0;
    for (let i = 0; i < count && ry !== Infinity; i++) {
      for (let j = i + 1; j < count; j++) {
        const across = Math.abs(unit[i]!.x - unit[j]!.x) * rx;
        if (across >= need.w) continue;
        const down = Math.abs(unit[i]!.y - unit[j]!.y);
        // Level with each other and too close across: no height separates them.
        ry = down < 1e-9 ? Infinity : Math.max(ry, need.h / down);
      }
    }
    if (ry <= rx * TALLEST) {
      return { rx, ry: Math.ceil(Math.max(ry, count > 2 ? rx * FLATTEST : 0)), unit };
    }
  }
}

/** Lay `count` nodes round an ellipse, with an optional column of nodes at its right. */
export function layoutRing({ count, node, gap, side }: RingOptions): RingLayout {
  const { rx, ry, unit } = fitEllipse(count, { w: node.w + gap.w, h: node.h + gap.h });
  const ringWidth = count === 0 ? 0 : 2 * rx + node.w;
  const ringHeight = count === 0 ? 0 : 2 * ry + node.h;

  const sideCount = side?.count ?? 0;
  const heading = side && sideCount > 0 ? (side.heading ?? 0) : 0;
  const sideHeight =
    side && sideCount > 0 ? heading + sideCount * side.node.h + (sideCount - 1) * side.gap : 0;
  const sideWidth = side && sideCount > 0 ? (count === 0 ? 0 : side.offset) + side.node.w : 0;

  const height = Math.max(ringHeight, sideHeight) + 2 * MARGIN;
  const centre = { x: MARGIN + ringWidth / 2, y: height / 2 };
  const sideX = MARGIN + ringWidth + sideWidth - (side?.node.w ?? 0) / 2;
  const sideTop = (height - sideHeight) / 2 + heading;

  return {
    width: ringWidth + sideWidth + 2 * MARGIN,
    height,
    centre: { x: Math.round(centre.x), y: Math.round(centre.y) },
    ring: unit.map(({ x, y }) => ({ x: Math.round(centre.x + x * rx), y: Math.round(centre.y + y * ry) })),
    side: side
      ? Array.from({ length: sideCount }, (_, i) => ({
          x: Math.round(sideX),
          y: Math.round(sideTop + side.node.h / 2 + i * (side.node.h + side.gap)),
        }))
      : [],
  };
}

/** A line as it is drawn: straight, or a curve pulled towards `via`. */
export type Path = { from: Point; to: Point; via?: Point };

/** The share of the way to the middle a line's control point is pulled. */
const BOW = 0.5;
/**
 * And the farthest it is pulled. A line between near neighbours starts far
 * from the middle; pulled all that share of the way, it would cross half
 * the ring to join two nodes that stand side by side.
 */
const BOW_LIMIT = 84;

/** The line from `from` to `to`, bowed towards `centre`. */
export function bowTowards(from: Point, to: Point, centre: Point): Path {
  const mid = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
  const pull = { x: (centre.x - mid.x) * BOW, y: (centre.y - mid.y) * BOW };
  const length = Math.hypot(pull.x, pull.y);
  const scale = length > BOW_LIMIT ? BOW_LIMIT / length : 1;
  return {
    from,
    to,
    via: { x: Math.round(mid.x + pull.x * scale), y: Math.round(mid.y + pull.y * scale) },
  };
}

/** The point a share `stop` of the way along a line, 0 at its start and 1 at its end. */
export function pointOn({ from, to, via }: Path, stop: number): Point {
  const rest = 1 - stop;
  // A straight line is the curve whose control point is its own middle.
  const control = via ?? { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
  return {
    x: Math.round(rest * rest * from.x + 2 * rest * stop * control.x + stop * stop * to.x),
    y: Math.round(rest * rest * from.y + 2 * rest * stop * control.y + stop * stop * to.y),
  };
}

type Box = { left: number; top: number; right: number; bottom: number };

function boxAt(centre: Point, size: Size, grow = 0): Box {
  return {
    left: centre.x - size.w / 2 - grow,
    right: centre.x + size.w / 2 + grow,
    top: centre.y - size.h / 2 - grow,
    bottom: centre.y + size.h / 2 + grow,
  };
}

function overlap(a: Box, b: Box): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

/** Whether two nodes of the given sizes, centred on the two points, touch. */
export function nodesOverlap(a: Point, aSize: Size, b: Point, bSize: Size): boolean {
  return overlap(boxAt(a, aSize), boxAt(b, bSize));
}

/** How far along its line a label may sit, the middle first. */
const LABEL_STOPS = [0.5, 0.4, 0.6, 0.3, 0.7];

/**
 * A place on each line for its label: the first stop along the line where
 * the label covers no node and no label placed before it. Lines are taken
 * in the order given, so the same lines get the same places. A label with no
 * free stop sits in the middle of its line.
 */
export function placeLabels(
  lines: readonly Path[],
  nodes: readonly { at: Point; size: Size }[],
  label: Size,
): Point[] {
  const taken = nodes.map(({ at, size }) => boxAt(at, size, 2));
  return lines.map((line) => {
    const stop = LABEL_STOPS.find((candidate) => {
      const box = boxAt(pointOn(line, candidate), label, 1);
      return !taken.some((other) => overlap(box, other));
    });
    const point = pointOn(line, stop ?? 0.5);
    taken.push(boxAt(point, label, 1));
    return point;
  });
}
