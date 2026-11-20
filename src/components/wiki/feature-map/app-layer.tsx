import { Waypoints } from "lucide-react";
import type { AppLayer as AppLayerModel } from "@/lib/wiki/feature-map/layers";
import { featureMapWikiUrl } from "@/lib/wiki/placement/reader-url";
import { Link } from "@/components/wiki/project-link";
import { Drawing, LIST_ONLY, NODE_LINK, NODE_LIST, PLACED, placeAt, type DrawnLine } from "./map-drawing";
import { bowTowards, layoutRing, placeLabels } from "./map-layout";
import { plural } from "./plural";

const NODE = { w: 180, h: 68 };
/** Room between two Feature domains for the line that joins them and its number. */
const GAP = { w: 44, h: 36 };
const LABEL = { w: 22, h: 20 };

/**
 * The first layer of the drawn map: the app as its top-level Feature
 * domains, and nothing inside them. A line joins two Feature domains whose
 * Features relate, with how many pairs of them do.
 */
export function AppLayer({ layer }: { layer: AppLayerModel }) {
  const { domains, lines } = layer;
  const { width, height, ring, centre } = layoutRing({ count: domains.length, node: NODE, gap: GAP });
  const drawn: DrawnLine[] = lines.map(({ a, b, count }) => ({
    ...bowTowards(ring[a]!, ring[b]!, centre),
    className: "stroke-foreground/45",
    // Thicker for more pairs, up to a width that still reads as a line.
    width: 1 + Math.min(count, 6) * 0.4,
  }));
  const labels = placeLabels(
    drawn,
    ring.map((at) => ({ at, size: NODE })),
    LABEL,
  );

  /** The Feature domains one Feature domain has a line to, in the layer's order. */
  const relatesTo = (index: number) =>
    lines.flatMap(({ a, b, count }) =>
      a === index || b === index ? [`${domains[a === index ? b : a]!.name} (${count})`] : [],
    );

  return (
    <>
      <Drawing width={width} height={height} lines={drawn}>
        <ol className={NODE_LIST} aria-label="Feature domains">
          {domains.map((domain, index) => {
            const related = relatesTo(index);
            return (
              <li key={domain.key} className={PLACED} style={placeAt(ring[index]!, NODE)}>
                <Link
                  href={featureMapWikiUrl({ domain: domain.key })}
                  data-feature-domain
                  // A fact of the node, apart from its words: a journey that needs a State chart starts here.
                  data-has-state-chart={domain.withStateChart > 0 ? "" : undefined}
                  data-has-relation={related.length > 0 ? "" : undefined}
                  className={NODE_LINK}
                >
                  <span className="block font-medium leading-snug">{domain.name}</span>
                  <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                    <span>{plural(domain.features, "Feature")}</span>
                    {domain.withStateChart > 0 && (
                      <span
                        className="flex items-center gap-1"
                        title={`${domain.withStateChart} of them link a State chart`}
                      >
                        <Waypoints className="size-3 shrink-0" aria-hidden />
                        {domain.withStateChart}
                        <span className={LIST_ONLY}>with a State chart</span>
                      </span>
                    )}
                  </span>
                  {related.length > 0 && (
                    <span className={`mt-0.5 block text-xs text-muted-foreground ${LIST_ONLY}`}>
                      Relates to: {related.join(", ")}
                    </span>
                  )}
                </Link>
              </li>
            );
          })}
        </ol>
        {/* The number on each line. A picture of what each node says in words. */}
        <div aria-hidden className="hidden @2xl:block">
          {lines.map(({ a, b, count }, index) => (
            <span
              key={`${a} ${b}`}
              className={`${PLACED} flex items-center justify-center rounded-full border border-border bg-background text-[11px] font-medium tabular-nums text-muted-foreground`}
              style={placeAt(labels[index]!, LABEL)}
            >
              {count}
            </span>
          ))}
        </div>
      </Drawing>
      <p className="mt-3 hidden text-xs text-muted-foreground @2xl:block" data-map-legend>
        A line joins two Feature domains whose Features share a State chart, a Page or a source
        file. Its number is how many pairs of Features do.{" "}
        <Waypoints className="inline size-3 align-[-1px]" aria-hidden /> counts the Features that
        link a State chart.
      </p>
    </>
  );
}
