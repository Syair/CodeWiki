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

import { layoutFlow, type FlowArrow as LayoutArrow, type FlowBox, type FlowLayout } from "@/lib/util/flow-layout";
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
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";

/** The sizes the view draws a diagram's words in, which the layout sizes its boxes for. */
export const FLOW_TYPE = {
  domain: { width: 208, nameChars: 26, nameLine: 20, padding: 12, countLine: 18 },
  feature: { width: 168, nameChars: 21, nameLine: 18, padding: 10, chartLine: 16, maxLines: 4 },
  label: { maxChars: 24, charWidth: 6.2, padding: 10, height: 18 },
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

export type FeatureMapFlows = {
  app: LaidOut<AppFlow>;
  /** By Feature domain key; a key the map does not hold has none. */
  domains: Record<string, LaidOut<DomainFlow>>;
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

async function layOutDomain(flow: DomainFlow): Promise<LaidOut<DomainFlow>> {
  const labels: Record<string, string> = {};
  for (const arrow of flow.arrows) {
    // An arrow inside the Feature domain points at a box that names its Feature; one to the edge names the Feature there.
    if (arrow.crosses) labels[arrow.id] = namedTargets(arrow.handOvers.map((pair) => farEnd(arrow, pair).name));
  }
  const boxes: FlowBox[] = [
    ...flow.features.map((feature) => ({
      id: featureNodeId(feature.featureId),
      width: FLOW_TYPE.feature.width,
      height: featureBoxHeight(feature.name, feature.chart !== null),
    })),
    ...flow.others.map((other) => ({
      id: domainNodeId(other.key),
      width: FLOW_TYPE.domain.width,
      height: domainBoxHeight(other.name),
    })),
  ];
  const arrows: LayoutArrow[] = flow.arrows.map((arrow) => ({
    id: arrow.id,
    from: arrow.from,
    to: arrow.to,
    ...(labels[arrow.id] ? { label: labelSize(labels[arrow.id]!) } : {}),
  }));
  return { flow, layout: await layoutFlow({ boxes, arrows }), labels };
}

/** Every level of `map`'s flow diagram, laid out. */
export async function layOutFeatureMapFlows(
  map: FeatureMap,
  states: LinkStates = ALL_LINKS_LIVE,
): Promise<FeatureMapFlows> {
  const [app, ...domains] = await Promise.all([
    layOutApp(appFlow(map, states)),
    ...openableDomains(map).map(async (key) => {
      const flow = domainFlow(map, key, states);
      return flow ? ([key, await layOutDomain(flow)] as const) : null;
    }),
  ]);
  return {
    app: app as LaidOut<AppFlow>,
    domains: Object.fromEntries(domains.filter((entry) => entry !== null)),
  };
}
