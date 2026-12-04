/**
 * Where the boxes and arrows of a flow diagram go: a layered layout, left to
 * right, of boxes whose sizes the caller has already decided, with arrows
 * routed at right angles around them and a place for each arrow's label.
 *
 * Computed by ELK (`elkjs`), chosen over dagre because dagre is no longer
 * maintained, and ELK routes arrows around boxes and places their labels
 * itself. It runs where it is asked, on the server, so a diagram's geometry
 * comes with its first render; the same input gives the same layout, which
 * is what keeps a view still across two loads. Every coordinate is absolute,
 * from the diagram's top left.
 *
 * A diagram of diagrams (a frame of boxes per group, the frames laid out by
 * how they relate) is composed by its caller: each frame laid out on its
 * own, the frames laid out as boxes, and an arrow between two frames routed
 * with {@link routeBetween}.
 */

import ELK, { type ElkExtendedEdge, type ElkNode } from "elkjs/lib/elk.bundled.js";

export type FlowBox = { id: string; width: number; height: number };

export type FlowArrow = {
  id: string;
  from: string;
  to: string;
  /** The label's words and size, when it has one. */
  label?: { text: string; width: number; height: number };
};

export type FlowLayoutInput = { boxes: FlowBox[]; arrows: FlowArrow[] };

export type Rect = { x: number; y: number; width: number; height: number };
export type Point = { x: number; y: number };

export type FlowLayout = {
  width: number;
  height: number;
  /** Every box by id. */
  boxes: Record<string, Rect>;
  /** Every arrow by id: its route from the first point to the last, and its label's place. */
  arrows: Record<string, { points: Point[]; label: Rect | null }>;
};

/** The room left around the diagram, between boxes, and between layers. */
export const MARGIN = 8;
const NODE_GAP = 28;
const LAYER_GAP = 36;

const LAYOUT_OPTIONS = {
  "elk.algorithm": "layered",
  "elk.direction": "RIGHT",
  "elk.edgeRouting": "ORTHOGONAL",
  "elk.padding": `[top=${MARGIN},left=${MARGIN},bottom=${MARGIN},right=${MARGIN}]`,
  "elk.spacing.nodeNode": String(NODE_GAP),
  "elk.layered.spacing.nodeNodeBetweenLayers": String(LAYER_GAP),
  "elk.spacing.edgeLabel": "4",
  "elk.edgeLabels.inline": "true",
  "elk.layered.nodePlacement.strategy": "BRANDES_KOEPF",
  // The input's order is the map's: keep it where crossings allow, so the layout reads like the map.
  "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
} as const;

const EMPTY: FlowLayout = { width: 0, height: 0, boxes: {}, arrows: {} };

/**
 * Puts `boxes` in rows under a laid-out flow, in their order, each row as
 * wide as the flow or three boxes, whichever is wider.
 */
function rowsBelow(flow: FlowLayout, boxes: readonly FlowBox[]): FlowLayout {
  if (boxes.length === 0) return flow;
  const widest = Math.max(...boxes.map((box) => box.width));
  const room = Math.max(flow.width - 2 * MARGIN, 3 * widest + 2 * NODE_GAP);
  const placed: Record<string, Rect> = {};
  let [x, y, rowHeight] = [MARGIN, flow.height > 0 ? flow.height - MARGIN + NODE_GAP : MARGIN, 0];
  let right = 0;
  for (const box of boxes) {
    if (x > MARGIN && x + box.width > MARGIN + room) {
      [x, y, rowHeight] = [MARGIN, y + rowHeight + NODE_GAP, 0];
    }
    placed[box.id] = { x, y, width: box.width, height: box.height };
    right = Math.max(right, x + box.width);
    rowHeight = Math.max(rowHeight, box.height);
    x += box.width + NODE_GAP;
  }
  return {
    ...flow,
    width: Math.max(flow.width, right + MARGIN),
    height: y + rowHeight + MARGIN,
    boxes: { ...flow.boxes, ...placed },
  };
}

/**
 * Lays out `input`. Pure in effect: the same input always gives the same
 * layout. The boxes no arrow touches are not part of the flow: they go in
 * rows under it, in their order, so what flows comes first and reads left to
 * right.
 */
export async function layoutFlow(input: FlowLayoutInput): Promise<FlowLayout> {
  const touched = new Set(input.arrows.flatMap((arrow) => [arrow.from, arrow.to]));
  const connected = input.boxes.filter((box) => touched.has(box.id));
  const loose = input.boxes.filter((box) => !touched.has(box.id));
  const flow = connected.length === 0 ? EMPTY : await layoutGraph({ ...input, boxes: connected });
  return rowsBelow(flow, loose);
}

async function layoutGraph(input: FlowLayoutInput): Promise<FlowLayout> {
  const edges: ElkExtendedEdge[] = input.arrows.map((arrow) => ({
    id: arrow.id,
    sources: [arrow.from],
    targets: [arrow.to],
    // ELK places no label without text: one given only a size is left at the origin.
    labels: arrow.label ? [{ id: `${arrow.id}:label`, ...arrow.label }] : [],
  }));
  const graph: ElkNode = {
    id: "root",
    layoutOptions: { ...LAYOUT_OPTIONS },
    children: input.boxes.map(({ id, width, height }) => ({ id, width, height })),
    edges,
  };
  const laid: ElkNode = await new ELK().layout(graph);

  const boxes: Record<string, Rect> = {};
  for (const child of laid.children ?? []) {
    boxes[child.id] = { x: child.x ?? 0, y: child.y ?? 0, width: child.width ?? 0, height: child.height ?? 0 };
  }
  const arrows: FlowLayout["arrows"] = {};
  for (const edge of (laid.edges ?? []) as ElkExtendedEdge[]) {
    const section = edge.sections?.[0];
    const points = section ? [section.startPoint, ...(section.bendPoints ?? []), section.endPoint] : [];
    const label = edge.labels?.[0];
    arrows[edge.id] = {
      points: points.map(({ x, y }) => ({ x, y })),
      label:
        label && label.x !== undefined && label.y !== undefined
          ? { x: label.x, y: label.y, width: label.width ?? 0, height: label.height ?? 0 }
          : null,
    };
  }
  return { width: laid.width ?? 0, height: laid.height ?? 0, boxes, arrows };
}

/** A frame of boxes laid out as one box of a larger flow: room above its boxes for its title, and at least its title's width. */
export type FlowGroup = { id: string; boxes: FlowBox[]; titleHeight: number; minWidth: number; padding: number };

/**
 * Lays out boxes framed in groups as one flow: ELK places every box and its
 * frame together and routes every arrow, one between two frames included,
 * around the boxes in its way. For a diagram whose arrows cross frames as
 * often as they stay inside one, where composing frames laid out apart
 * ({@link routeBetween}) would draw arrows through boxes. Every coordinate
 * is absolute, the frames' and their boxes' alike; a frame's id is a box of
 * the result. `loose` boxes sit in no frame and are laid out beside them, in
 * the same flow, so an arrow to one is routed like any other. An arrow's
 * label is placed on its route, as in {@link layoutFlow}.
 */
export async function layoutGroupedFlow(input: {
  groups: FlowGroup[];
  loose?: FlowBox[];
  arrows: FlowArrow[];
}): Promise<FlowLayout> {
  const loose = input.loose ?? [];
  if (input.groups.length === 0 && loose.length === 0) return EMPTY;
  const graph: ElkNode = {
    id: "root",
    layoutOptions: {
      ...LAYOUT_OPTIONS,
      "elk.hierarchyHandling": "INCLUDE_CHILDREN",
      "elk.json.shapeCoords": "ROOT",
      "elk.json.edgeCoords": "ROOT",
    },
    children: [
      ...input.groups.map(
        (group): ElkNode => ({
          id: group.id,
          layoutOptions: {
            "elk.padding": `[top=${group.titleHeight},left=${group.padding},bottom=${group.padding},right=${group.padding}]`,
            "elk.nodeSize.constraints": "MINIMUM_SIZE",
            "elk.nodeSize.minimum": `(${group.minWidth}, ${group.titleHeight})`,
          },
          children: group.boxes.map(({ id, width, height }) => ({ id, width, height })),
        }),
      ),
      ...loose.map(({ id, width, height }): ElkNode => ({ id, width, height })),
    ],
    edges: input.arrows.map((arrow) => ({
      id: arrow.id,
      sources: [arrow.from],
      targets: [arrow.to],
      // ELK places no label without text: one given only a size is left at the origin.
      labels: arrow.label ? [{ id: `${arrow.id}:label`, ...arrow.label }] : [],
    })),
  };
  const laid: ElkNode = await new ELK().layout(graph);

  const boxes: Record<string, Rect> = {};
  for (const group of laid.children ?? []) {
    for (const node of [group, ...(group.children ?? [])]) {
      boxes[node.id] = { x: node.x ?? 0, y: node.y ?? 0, width: node.width ?? 0, height: node.height ?? 0 };
    }
  }
  const arrows: FlowLayout["arrows"] = {};
  for (const edge of (laid.edges ?? []) as ElkExtendedEdge[]) {
    const section = edge.sections?.[0];
    const points = section ? [section.startPoint, ...(section.bendPoints ?? []), section.endPoint] : [];
    const label = edge.labels?.[0];
    arrows[edge.id] = {
      points: points.map(({ x, y }) => ({ x, y })),
      label:
        label && label.x !== undefined && label.y !== undefined
          ? { x: label.x, y: label.y, width: label.width ?? 0, height: label.height ?? 0 }
          : null,
    };
  }
  return { width: laid.width ?? 0, height: laid.height ?? 0, boxes, arrows };
}

/**
 * A right-angled route from one box to another that were laid out apart:
 * out of the side of `from` that faces `to`, across, and into the facing
 * side of `to`. It does not avoid the boxes in between, so a caller uses it
 * for the few arrows between frames that a layered layout already put in
 * order. `lane` moves the leg across the gap sideways, so arrows that cross
 * the same gap do not draw over one another.
 */
export function routeBetween(from: Rect, to: Rect, lane = 0): Point[] {
  const middle = (rect: Rect) => ({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
  const [a, b] = [middle(from), middle(to)];
  if (to.x >= from.x + from.width || to.x + to.width <= from.x) {
    const rightward = to.x >= from.x + from.width;
    const start = { x: rightward ? from.x + from.width : from.x, y: a.y };
    const end = { x: rightward ? to.x : to.x + to.width, y: b.y };
    const across = (start.x + end.x) / 2 + lane;
    return [start, { x: across, y: start.y }, { x: across, y: end.y }, end];
  }
  const downward = to.y >= from.y + from.height;
  const start = { x: a.x, y: downward ? from.y + from.height : from.y };
  const end = { x: b.x, y: downward ? to.y : to.y + to.height };
  const across = (start.y + end.y) / 2 + lane;
  return [start, { x: start.x, y: across }, { x: end.x, y: across }, end];
}
