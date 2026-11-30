/**
 * Where the boxes and arrows of a flow diagram go: a layered layout, left to
 * right, of boxes whose sizes the caller has already decided, with arrows
 * routed at right angles around them and a place for each arrow's label. A
 * box may hold boxes of its own, drawn as a frame around them.
 *
 * Computed by ELK (`elkjs`), chosen over dagre because dagre is no longer
 * maintained and lays out frames poorly, and the overview of a Feature map
 * draws each Feature domain as one. It runs where it is asked, on the
 * server, so a diagram's geometry comes with its first render; the same
 * input gives the same layout, which is what keeps a view still across two
 * loads. Every coordinate is absolute, from the diagram's top left.
 */

import ELK, { type ElkExtendedEdge, type ElkNode } from "elkjs/lib/elk.bundled.js";

export type FlowBox = {
  id: string;
  width: number;
  height: number;
  /** Boxes drawn inside this one; it is then a frame, sized to hold them. */
  children?: FlowBox[];
  /** The frame's room above its children, for its title. */
  titleHeight?: number;
};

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
  /** Every box, frames included, by id. */
  boxes: Record<string, Rect>;
  /** Every arrow by id: its route from the first point to the last, and its label's place. */
  arrows: Record<string, { points: Point[]; label: Rect | null }>;
};

/** The room left around the diagram, between boxes, and between layers. */
const MARGIN = 8;
const NODE_GAP = 28;
const LAYER_GAP = 36;
const FRAME_PADDING = 16;

const LAYOUT_OPTIONS = {
  "elk.algorithm": "layered",
  "elk.direction": "RIGHT",
  "elk.edgeRouting": "ORTHOGONAL",
  "elk.json.edgeCoords": "ROOT",
  "elk.json.shapeCoords": "ROOT",
  "elk.padding": `[top=${MARGIN},left=${MARGIN},bottom=${MARGIN},right=${MARGIN}]`,
  "elk.spacing.nodeNode": String(NODE_GAP),
  "elk.layered.spacing.nodeNodeBetweenLayers": String(LAYER_GAP),
  "elk.spacing.edgeLabel": "4",
  "elk.edgeLabels.inline": "true",
  "elk.layered.nodePlacement.strategy": "BRANDES_KOEPF",
  // The input's order is the map's: keep it where crossings allow, so the layout reads like the map.
  "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
} as const;

function toElk(box: FlowBox): ElkNode {
  if (!box.children?.length) return { id: box.id, width: box.width, height: box.height };
  const top = FRAME_PADDING + (box.titleHeight ?? 0);
  return {
    id: box.id,
    layoutOptions: {
      "elk.padding": `[top=${top},left=${FRAME_PADDING},bottom=${FRAME_PADDING},right=${FRAME_PADDING}]`,
      "elk.nodeSize.minimum": `(${box.width},${box.height})`,
    },
    children: box.children.map(toElk),
  };
}

function collect(node: ElkNode, into: Record<string, Rect>): void {
  for (const child of node.children ?? []) {
    into[child.id] = { x: child.x ?? 0, y: child.y ?? 0, width: child.width ?? 0, height: child.height ?? 0 };
    collect(child, into);
  }
}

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
 * layout. In a diagram with no frame, the boxes no arrow touches are not
 * part of the flow: they go in rows under it, in their order, so what flows
 * comes first and reads left to right.
 */
export async function layoutFlow(input: FlowLayoutInput): Promise<FlowLayout> {
  const framed = input.boxes.some((box) => box.children?.length);
  if (!framed) {
    const touched = new Set(input.arrows.flatMap((arrow) => [arrow.from, arrow.to]));
    const loose = input.boxes.filter((box) => !touched.has(box.id));
    if (loose.length > 0) {
      const flow =
        loose.length === input.boxes.length
          ? { width: 0, height: 0, boxes: {}, arrows: {} }
          : await layoutGraph({ ...input, boxes: input.boxes.filter((box) => touched.has(box.id)) }, false);
      return rowsBelow(flow, loose);
    }
  }
  return layoutGraph(input, framed);
}

async function layoutGraph(input: FlowLayoutInput, framed: boolean): Promise<FlowLayout> {
  const elk = new ELK();
  const edges: ElkExtendedEdge[] = input.arrows.map((arrow) => ({
    id: arrow.id,
    sources: [arrow.from],
    targets: [arrow.to],
    // ELK places no label without text: one given only a size is left at the origin.
    labels: arrow.label ? [{ id: `${arrow.id}:label`, ...arrow.label }] : [],
  }));
  const graph: ElkNode = {
    id: "root",
    layoutOptions: {
      ...LAYOUT_OPTIONS,
      // Arrows between boxes in different frames need the frames laid out as one graph.
      ...(framed ? { "elk.hierarchyHandling": "INCLUDE_CHILDREN" } : {}),
    },
    children: input.boxes.map(toElk),
    edges,
  };
  const laid: ElkNode = await elk.layout(graph);

  const boxes: Record<string, Rect> = {};
  collect(laid, boxes);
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
