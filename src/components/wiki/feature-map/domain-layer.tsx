import { LayoutGrid, Waypoints } from "lucide-react";
import type {
  ChartMark,
  DomainLayer as DomainLayerModel,
  DomainLayerNode,
} from "@/lib/wiki/feature-map/layers";
import { RELATION_KINDS } from "@/lib/wiki/feature-map/relations";
import { featureMapWikiUrl, featureWikiUrl } from "@/lib/wiki/placement/reader-url";
import { Link } from "@/components/wiki/project-link";
import {
  Drawing,
  KIND_WORDS,
  LINE_OF_KIND,
  LineSample,
  LIST_ONLY,
  NODE_LINK,
  NODE_LIST,
  PLACED,
  placeAt,
} from "./map-drawing";
import { aroundRing, bowTowards, layoutRing } from "./map-layout";
import { plural } from "./plural";

const NODE = { w: 132, h: 62 };
const GAP = { w: 16, h: 18 };
const OUTSIDE = { w: 148, h: 68 };
const OUTSIDE_GAP = 10;
/** Between the ring and the column of Features from outside. */
const OUTSIDE_OFFSET = 28;
/** The heading over that column, where the layer is drawn. */
const OUTSIDE_HEADING = 34;

const MARK =
  "flex shrink-0 items-center gap-1 rounded border border-border bg-background px-1.5 py-px text-[11px] font-medium text-muted-foreground " +
  "@2xl:absolute @2xl:-right-1.5 @2xl:-top-2 @2xl:rounded-full @2xl:p-1";

/** Whether a Feature links a State chart or waits for one: an icon on the drawing, said in words in the list. */
function StateChartMark({ chart }: { chart: ChartMark }) {
  if (!chart) return null;
  const words = chart === "linked" ? "State chart" : "State chart waiting";
  return (
    <span className={`${MARK} ${chart === "waiting" ? "border-dashed" : ""}`} title={words} data-chart-mark={chart}>
      <Waypoints className={`size-3 ${chart === "linked" ? "text-primary" : "opacity-60"}`} aria-hidden />
      <span className={LIST_ONLY}>{words}</span>
    </span>
  );
}

function nameOf(node: DomainLayerNode): string {
  return node.kind === "domain" ? node.domain.name : node.feature.name;
}

/**
 * The second layer of the drawn map: one Feature domain as its Features. A
 * line joins two Features that relate, drawn as its strongest kind. A
 * Feature of another Feature domain that relates to one of these stands at
 * the side, under the name of its own Feature domain.
 */
export function DomainLayer({ layer }: { layer: DomainLayerModel }) {
  const { nodes, lines } = layer;
  const inside = nodes.filter((node) => node.kind !== "outside");
  const outside = nodes.filter((node) => node.kind === "outside");
  // The lines that leave the ring for the column at its side, in the layer's order.
  const toOutside = lines.filter((line) => line.b >= inside.length);
  const layout = layoutRing({
    count: inside.length,
    node: NODE,
    gap: GAP,
    side: {
      count: outside.length,
      node: OUTSIDE,
      gap: OUTSIDE_GAP,
      offset: OUTSIDE_OFFSET,
      heading: OUTSIDE_HEADING,
      lines: toOutside.length,
    },
  });
  const pointOf = (index: number) =>
    index < inside.length ? layout.ring[index]! : layout.side[index - inside.length]!;

  /** What one node has a line to, in the layer's order, each with the kind of the line. */
  const relatesTo = (index: number) =>
    lines.flatMap(({ a, b, kind }) =>
      a === index || b === index ? [`${nameOf(nodes[a === index ? b : a]!)} (${KIND_WORDS[kind]})`] : [],
    );
  const relation = (index: number) => {
    const related = relatesTo(index);
    return related.length > 0 ? (
      <span className={`mt-0.5 block text-xs text-muted-foreground ${LIST_ONLY}`}>
        Relates to: {related.join(", ")}
      </span>
    ) : null;
  };
  const kinds = RELATION_KINDS.filter((kind) => lines.some((line) => line.kind === kind));
  const marks = new Set(nodes.map((node) => (node.kind === "domain" ? null : node.chart)));

  if (inside.length === 0) {
    return <p className="text-sm text-muted-foreground">No Feature is in this Feature domain.</p>;
  }

  return (
    <>
      <Drawing
        width={layout.width}
        height={layout.height}
        lines={lines.map((line) => ({
          ...(line.b < inside.length
            ? bowTowards(pointOf(line.a), pointOf(line.b), layout.centre)
            : aroundRing(layout, pointOf(line.a), pointOf(line.b), toOutside.indexOf(line))),
          ...LINE_OF_KIND[line.kind],
        }))}
      >
        <ol className={NODE_LIST} aria-label={`Features of ${layer.name}`}>
          {inside.map((node, index) => (
            <li
              key={node.kind === "domain" ? node.domain.key : node.feature.featureId}
              className={PLACED}
              style={placeAt(layout.ring[index]!, NODE)}
            >
              {node.kind === "domain" ? (
                <Link
                  href={featureMapWikiUrl({ domain: node.domain.key })}
                  data-feature-domain
                  data-has-state-chart={node.domain.withStateChart > 0 ? "" : undefined}
                  className={`${NODE_LINK} @2xl:border-dashed`}
                >
                  <span className="flex items-center gap-1.5 font-medium leading-snug @2xl:text-[13px]">
                    <LayoutGrid className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="min-w-0 @2xl:line-clamp-2">{node.domain.name}</span>
                  </span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    Feature domain, {plural(node.domain.features, "Feature")}
                  </span>
                  {relation(index)}
                </Link>
              ) : (
                <Link
                  href={featureWikiUrl(node.feature)}
                  data-links-state-chart={node.chart === "linked" ? "" : undefined}
                  // A fact of the node, apart from its words: a line of this layer ends here.
                  data-has-relation={relatesTo(index).length > 0 ? "" : undefined}
                  title={node.feature.userGoal}
                  className={NODE_LINK}
                >
                  <span className="flex items-center gap-2 @2xl:block">
                    <span className="min-w-0 font-medium leading-snug @2xl:line-clamp-3 @2xl:text-[12.5px]">
                      {node.feature.name}
                    </span>
                    <StateChartMark chart={node.chart} />
                  </span>
                  <span className="mt-0.5 block text-sm text-muted-foreground @2xl:hidden">
                    {node.feature.userGoal}
                  </span>
                  {relation(index)}
                </Link>
              )}
            </li>
          ))}
        </ol>

        {outside.length > 0 && (
          <section aria-labelledby="outside-features-title" className="mt-6 @2xl:mt-0">
            <h2
              id="outside-features-title"
              className="mb-2 text-sm font-semibold @2xl:absolute @2xl:left-[var(--x)] @2xl:top-[var(--y)] @2xl:mb-0 @2xl:w-[var(--w)] @2xl:text-[11px] @2xl:font-medium @2xl:leading-tight @2xl:text-muted-foreground"
              style={placeAt(
                { x: layout.side[0]!.x, y: layout.side[0]!.y - OUTSIDE.h / 2 - OUTSIDE_HEADING / 2 },
                { w: OUTSIDE.w, h: OUTSIDE_HEADING },
              )}
            >
              Related Features in other Feature domains
            </h2>
            <ol className={NODE_LIST}>
              {outside.map((node, index) =>
                node.kind !== "outside" ? null : (
                  <li key={node.feature.featureId} className={PLACED} style={placeAt(layout.side[index]!, OUTSIDE)}>
                    <Link
                      href={featureWikiUrl(node.feature)}
                      data-outside-feature
                      data-links-state-chart={node.chart === "linked" ? "" : undefined}
                      title={node.feature.userGoal}
                      className={`${NODE_LINK} @2xl:border-dashed`}
                    >
                      <span className="flex items-center gap-2 @2xl:block">
                        <span className="min-w-0 font-medium leading-snug @2xl:line-clamp-2 @2xl:text-[12.5px]">
                          {node.feature.name}
                        </span>
                        <StateChartMark chart={node.chart} />
                      </span>
                      <span className="mt-0.5 block text-xs text-muted-foreground @2xl:truncate @2xl:text-[11px]">
                        {node.domain ? node.domain.name : "Not in a Feature domain"}
                      </span>
                      {relation(inside.length + index)}
                    </Link>
                  </li>
                ),
              )}
            </ol>
          </section>
        )}
      </Drawing>

      <ul
        aria-hidden
        data-map-legend
        className="mt-3 hidden flex-wrap items-center gap-x-5 gap-y-1 text-xs text-muted-foreground @2xl:flex"
      >
        {kinds.map((kind) => (
          <li key={kind} className="flex items-center gap-1.5">
            <LineSample kind={kind} />
            Two Features with the {KIND_WORDS[kind]}
          </li>
        ))}
        {marks.has("linked") && (
          <li className="flex items-center gap-1.5">
            <Waypoints className="size-3 text-primary" aria-hidden />
            Links a State chart
          </li>
        )}
        {marks.has("waiting") && (
          <li className="flex items-center gap-1.5">
            <Waypoints className="size-3 opacity-60" aria-hidden />
            Waits for a State chart
          </li>
        )}
        {kinds.length === 0 && <li>No two Features of this Feature domain relate.</li>}
      </ul>
    </>
  );
}
