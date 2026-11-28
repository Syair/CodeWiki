import { ChevronRight, Link2 } from "lucide-react";
import type { DomainLayer, FeatureTie } from "@/lib/wiki/feature-map/layers";
import type { FeatureRelationKind } from "@/lib/wiki/feature-map/relations";
import type { Feature } from "@/lib/wiki/feature-map/schema";
import { featureWikiUrl } from "@/lib/wiki/placement/reader-url";
import { viewReason, type SharedThingNames } from "@/lib/wiki/reader/feature-view-model";
import { Link } from "@/components/wiki/project-link";
import { LINK } from "./feature-detail";
import { TIE_TAG } from "./map-drawing";
import { plural } from "./plural";
import { KIND_ICON, listed, ThingName } from "./relation-words";
import type { PreviewEntry } from "./relation-preview";

/** The rule down a tie card's left side, in its kind's style. */
const RULE: Record<FeatureRelationKind, string> = {
  "state-chart": "border-l-primary/70 bg-primary/[0.03]",
  "hand-over": "border-l-primary/70 [border-left-style:dotted]",
  page: "border-l-foreground/60",
  "source-file": "border-l-foreground/50 [border-left-style:dashed]",
};

function TieCard({
  tie,
  names,
  featureOf,
}: {
  tie: FeatureTie;
  names: SharedThingNames;
  featureOf: ReadonlyMap<string, Feature>;
}) {
  const [head, ...also] = tie.reasons.map((reason) => viewReason(reason, names));
  const Icon = KIND_ICON[tie.kind];
  const lights = tie.featureIds.map((id): PreviewEntry => ({ id, kind: tie.kind, tag: TIE_TAG[tie.kind] }));
  return (
    <li
      data-tie
      data-related={JSON.stringify(lights)}
      className={`rounded-lg border border-l-[3px] border-border px-3 py-2.5 text-sm ${RULE[tie.kind]}`}
    >
      <p className="flex items-start gap-1.5 font-medium leading-snug">
        <Icon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span>
          <ThingName reason={head!} />
        </span>
      </p>
      {also.length > 0 && (
        <p className="mt-0.5 pl-5 text-[13px] text-muted-foreground">
          Also {listed(also.map((reason, index) => <ThingName key={index} reason={reason} lead={false} />))}.
        </p>
      )}
      <ul className="mt-1.5 space-y-0.5 pl-5">
        {tie.featureIds.map((id) => {
          const feature = featureOf.get(id)!;
          return (
            <li key={id}>
              <Link href={featureWikiUrl(feature)} className={LINK}>
                {feature.name}
              </Link>
            </li>
          );
        })}
        {tie.others.map(({ feature, domain }) => (
          <li key={feature.featureId}>
            <Link href={featureWikiUrl(feature)} className={LINK}>
              {feature.name}
            </Link>{" "}
            <span className="text-xs text-muted-foreground">in {domain ? domain.name : "no Feature domain"}</span>
          </li>
        ))}
      </ul>
    </li>
  );
}

const TIE_GRID = "mt-3 grid grid-cols-1 gap-3 @lg:grid-cols-2 @3xl:grid-cols-3";

/**
 * What ties the Features of an open Feature domain together, said once at
 * rest: each State chart, Page or source file two or more of them share,
 * with the Features that share it. It reads without a pointer, on a touch
 * screen and to a screen reader alike. The ties that are only source files
 * wait in a closed list unless nothing stronger ties them. Then the
 * Features that relate to nothing yet.
 */
export function DomainTies({ layer, names }: { layer: DomainLayer; names: SharedThingNames }) {
  const featureOf = new Map(layer.features.map(({ feature }) => [feature.featureId, feature]));
  const strong = layer.ties.filter((tie) => tie.kind !== "source-file");
  const files = layer.ties.filter((tie) => tie.kind === "source-file");
  const fileCount = files.reduce((sum, tie) => sum + tie.reasons.length, 0);
  if (layer.features.length === 0) return null;

  return (
    <section aria-labelledby="domain-ties-title" className="mt-6 border-t border-border pt-4">
      <h3
        id="domain-ties-title"
        className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground"
      >
        <Link2 className="size-3.5" aria-hidden />
        What ties these Features together
      </h3>
      {layer.ties.length === 0 && (
        <p className="mt-2 text-sm text-muted-foreground">
          No two of these Features link the same State chart or Page, or cite the same source file.
        </p>
      )}
      {strong.length > 0 && (
        <ul className={TIE_GRID}>
          {strong.map((tie, index) => (
            <TieCard key={index} tie={tie} names={names} featureOf={featureOf} />
          ))}
        </ul>
      )}
      {files.length > 0 && (
        <details open={strong.length === 0} className="group mt-3">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
            <ChevronRight className="size-3.5 shrink-0 transition-transform group-open:rotate-90" aria-hidden />
            {plural(fileCount, "source file")} cited by more than one of them
          </summary>
          <ul className={TIE_GRID}>
            {files.map((tie, index) => (
              <TieCard key={index} tie={tie} names={names} featureOf={featureOf} />
            ))}
          </ul>
        </details>
      )}
      {layer.alone.length > 0 && (
        <p className="mt-4 text-sm leading-relaxed">
          <span className="text-muted-foreground">Relate to nothing yet: </span>
          {layer.alone.map((id, index) => {
            const feature = featureOf.get(id)!;
            return (
              <span key={id}>
                {index > 0 && ", "}
                <Link href={featureWikiUrl(feature)} className={LINK}>
                  {feature.name}
                </Link>
              </span>
            );
          })}
        </p>
      )}
    </section>
  );
}
