/**
 * The geometry of the Feature map's flow diagram, for every level a reader
 * can open from one request: the first level, and each Feature domain's
 * second level. The navigator moves between levels without asking the
 * server again, so every layout is computed here, from the map, on every
 * request, and asks no **Agent** anything.
 *
 * A box's size is decided before the layout from its words, with the type
 * sizes the view draws them in ({@link FLOW_TYPE}): the view clamps what
 * would not fit, so an estimate a little off never breaks the diagram.
 */

import { layoutFlow, routeBetween, type FlowArrow as LayoutArrow, type FlowBox, type FlowLayout } from "@/lib/util/flow-layout";
import {
  appFlow,
  domainFlow,
  domainNodeId,
  farEnd,
  featureNodeId,
  openableDomains,
  type AppFlow,
  type DomainFlow,
} from "@/lib/wiki/feature-map/flow";
import { ALL_LINKS_LIVE, type LinkStates } from "@/lib/wiki/feature-map/link-states";
import { aloneNodeId, frameNodeId, overviewFlow, type OverviewFlow } from "@/lib/wiki/feature-map/overview";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";

/** The sizes the view draws a diagram's words in, which the layout sizes its boxes for. */
export const FLOW_TYPE = {
  domain: { width: 208, nameChars: 26, nameLine: 20, padding: 12, countLine: 18 },
  feature: { width: 168, nameChars: 21, nameLine: 18, padding: 10, chartLine: 16, maxLines: 4 },
  label: { maxChars: 24, charWidth: 6.2, padding: 10, height: 18 },
  frame: { titleHeight: 26, titleCharWidth: 7.4, padding: 8, laneGap: 8 },
  alone: { width: 176, height: 40 },
} as const;

/** How many lines `text` wraps to at `chars` a line, word by word. */
export function wrappedLines(text: string, chars: number): number {
  let lines = 1;
  let used = 0;
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const length = Math.min(word.length, chars);
    if (used === 0) used = length;
    else if (used + 1 + length <= chars) used += 1 + length;
    else {
      lines += 1;
      used = length;
    }
  }
  return lines;
}

/** An arrow label's words: the first Feature it names, cut to fit, and how many more it stands for. */
export function arrowLabel(first: string, more: number): string {
  const { maxChars } = FLOW_TYPE.label;
  const suffix = more > 0 ? ` +${more}` : "";
  const room = maxChars - suffix.length;
  const name = first.length > room ? `${first.slice(0, room - 1).trimEnd()}…` : first;
  return `${name}${suffix}`;
}

function labelSize(text: string) {
  const { charWidth, padding, height } = FLOW_TYPE.label;
  return { text, width: Math.ceil(text.length * charWidth + padding), height };
}

function domainBoxHeight(name: string): number {
  const { nameChars, nameLine, padding, countLine } = FLOW_TYPE.domain;
  return padding * 2 + wrappedLines(name, nameChars) * nameLine + countLine;
}

function featureBoxHeight(name: string, chart: boolean): number {
  const { nameChars, nameLine, padding, chartLine, maxLines } = FLOW_TYPE.feature;
  return padding * 2 + Math.min(wrappedLines(name, nameChars), maxLines) * nameLine + (chart ? chartLine : 0);
}

/** One level's flow, with its geometry and the words of each arrow's label. */
export type LaidOut<Flow> = { flow: Flow; layout: FlowLayout; labels: Record<string, string> };

export type LaidOutDomain = LaidOut<DomainFlow> & {
  /** The one arrow named inside an edge box, by box id. Shared boxes keep their labels on the arrows. */
  boxLabels: Record<string, string>;
};

export type FeatureMapFlows = {
  app: LaidOut<AppFlow>;
  /** Every hand-over path in one diagram, framed by Feature domain. */
  overview: LaidOut<OverviewFlow>;
  /** By Feature domain key; a key the map does not hold has none. */
  domains: Record<string, LaidOutDomain>;
};

/**
 * An arrow's label: the Feature its first hand-over names, and how many more
 * hand-overs it carries, whichever Features they name.
 */
function namedTargets(names: readonly string[]): string {
  return arrowLabel(names[0]!, names.length - 1);
}

async function layOutApp(flow: AppFlow): Promise<LaidOut<AppFlow>> {
  const labels = Object.fromEntries(
    flow.arrows.map((arrow) => [arrow.id, namedTargets(arrow.handOvers.map((pair) => pair.to.name))]),
  );
  const boxes: FlowBox[] = flow.domains.map((domain) => ({
    id: domainNodeId(domain.key),
    width: FLOW_TYPE.domain.width,
    height: domainBoxHeight(domain.name),
  }));
  const arrows: LayoutArrow[] = flow.arrows.map((arrow) => ({
    id: arrow.id,
    from: domainNodeId(arrow.from),
    to: domainNodeId(arrow.to),
    label: labelSize(labels[arrow.id]!),
  }));
  return { flow, layout: await layoutFlow({ boxes, arrows }), labels };
}

async function layOutDomain(flow: DomainFlow): Promise<LaidOutDomain> {
  const labels: Record<string, string> = {};
  const atEdge = new Map<string, string | null>();
  for (const arrow of flow.arrows) {
    if (!arrow.crosses) continue;
    labels[arrow.id] = namedTargets(arrow.handOvers.map((pair) => farEnd(arrow, pair).name));
    const edge = arrow.from.startsWith("domain:") ? arrow.from : arrow.to;
    atEdge.set(edge, atEdge.has(edge) ? null : arrow.id);
  }
  // An inline label costs an entire layer in ELK. A single arrow can name
  // its far end in the dashed box without obscuring which hand-over it is.
  const boxLabels: Record<string, string> = {};
  for (const [id, arrow] of atEdge) if (arrow) boxLabels[id] = arrow;
  const inBox = new Set(Object.values(boxLabels));
  const boxes: FlowBox[] = [
    ...flow.features.map((feature) => ({
      id: featureNodeId(feature.featureId),
      width: FLOW_TYPE.feature.width,
      height: featureBoxHeight(feature.name, feature.chart !== null),
    })),
    ...flow.others.map((other) => ({
      id: domainNodeId(other.key),
      width: FLOW_TYPE.domain.width,
      height: domainBoxHeight(other.name) + (boxLabels[domainNodeId(other.key)] ? FLOW_TYPE.label.height : 0),
    })),
  ];
  const arrows: LayoutArrow[] = flow.arrows.map((arrow) => ({
    id: arrow.id,
    from: arrow.from,
    to: arrow.to,
    ...(labels[arrow.id] && !inBox.has(arrow.id) ? { label: labelSize(labels[arrow.id]!) } : {}),
  }));
  return { flow, layout: await layoutFlow({ boxes, arrows }), labels, boxLabels };
}

/**
 * The overview, composed from flows: each frame's Features laid out on their
 * own with the hand-overs inside it, then the frames laid out as boxes by the
 * hand-overs between them, so frames that hand over sit in the order they do
 * and a frame no hand-over leaves or reaches goes in the rows below. A
 * hand-over between two frames is routed from box to box across the gap.
 */
async function layOutOverview(flow: OverviewFlow): Promise<LaidOut<OverviewFlow>> {
  const { frame, alone } = FLOW_TYPE;
  const frameOf = new Map<string, string>();
  for (const domain of flow.frames) {
    for (const feature of domain.features) frameOf.set(featureNodeId(feature.featureId), domain.key);
  }
  // Partition once, in map order. Frame layout is directional, but the
  // lanes in a gap are shared by the arrows going both ways.
  const inside = new Map<string, LayoutArrow[]>();
  const between = new Map<string, LayoutArrow>();
  const crossing: { arrow: LayoutArrow; gap: string; position: number }[] = [];
  const laneCounts = new Map<string, number>();
  for (const { id, from, to } of flow.arrows) {
    const a = frameOf.get(from)!;
    const b = frameOf.get(to)!;
    const arrow = { id, from, to };
    if (a === b) {
      const group = inside.get(a);
      if (group) group.push(arrow);
      else inside.set(a, [arrow]);
    } else {
      const edge = `${frameNodeId(a)}>${frameNodeId(b)}`;
      between.set(edge, { id: edge, from: frameNodeId(a), to: frameNodeId(b) });
      const gap = [a, b].sort().join(" ");
      const position = laneCounts.get(gap) ?? 0;
      crossing.push({ arrow, gap, position });
      laneCounts.set(gap, position + 1);
    }
  }

  const insides = await Promise.all(
    flow.frames.map((domain) =>
      layoutFlow({
        boxes: [
          ...domain.features.map((feature) => ({
            id: featureNodeId(feature.featureId),
            width: FLOW_TYPE.feature.width,
            height: featureBoxHeight(feature.name, feature.chart !== null),
          })),
          ...(domain.alone.length > 0 ? [{ id: aloneNodeId(domain.key), ...alone }] : []),
        ],
        arrows: inside.get(domain.key) ?? [],
      }),
    ),
  );

  const frames = await layoutFlow({
    boxes: flow.frames.map((domain, index) => ({
      id: frameNodeId(domain.key),
      width: Math.max(insides[index]!.width + 2 * frame.padding, Math.ceil(domain.name.length * frame.titleCharWidth) + 3 * frame.padding),
      height: frame.titleHeight + insides[index]!.height + frame.padding,
    })),
    arrows: [...between.values()],
  });

  const boxes: FlowLayout["boxes"] = { ...frames.boxes };
  const arrows: FlowLayout["arrows"] = {};
  flow.frames.forEach((domain, index) => {
    const at = frames.boxes[frameNodeId(domain.key)]!;
    const [dx, dy] = [at.x + frame.padding, at.y + frame.titleHeight];
    const inner = insides[index]!;
    for (const [id, rect] of Object.entries(inner.boxes)) boxes[id] = { ...rect, x: rect.x + dx, y: rect.y + dy };
    for (const [id, arrow] of Object.entries(inner.arrows)) {
      arrows[id] = { points: arrow.points.map(({ x, y }) => ({ x: x + dx, y: y + dy })), label: null };
    }
  });
  // The arrows that cross one gap, either way, each take a lane of their own across it.
  for (const { arrow, gap, position } of crossing) {
    const lane = (position - (laneCounts.get(gap)! - 1) / 2) * frame.laneGap;
    arrows[arrow.id] = { points: routeBetween(boxes[arrow.from]!, boxes[arrow.to]!, lane), label: null };
  }
  return { flow, layout: { width: frames.width, height: frames.height, boxes, arrows }, labels: {} };
}

/** Every level of `map`'s flow diagram, laid out. */
export async function layOutFeatureMapFlows(
  map: FeatureMap,
  states: LinkStates = ALL_LINKS_LIVE,
): Promise<FeatureMapFlows> {
  const [app, overview, domains] = await Promise.all([
    layOutApp(appFlow(map, states)),
    layOutOverview(overviewFlow(map, states)),
    Promise.all(
      openableDomains(map).map(async (key) => {
        const flow = domainFlow(map, key, states);
        return flow ? [[key, await layOutDomain(flow)] as const] : [];
      }),
    ),
  ]);
  return { app, overview, domains: Object.fromEntries(domains.flat()) };
}
