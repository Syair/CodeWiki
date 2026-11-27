import { Fragment, useContext } from "react";
import { FileText, LayoutGrid, Link2, Waypoints } from "lucide-react";
import type { DomainFeature, DomainLayer, DomainSummary } from "@/lib/wiki/feature-map/layers";
import type { FailedBinding } from "@/lib/wiki/map-integrator/binding-store";
import { featureMapWikiUrl, featureWikiUrl } from "@/lib/wiki/placement/reader-url";
import type { FeatureView, RelatedFeatureView, SharedThingNames } from "@/lib/wiki/reader/feature-view-model";
import { Link } from "@/components/wiki/project-link";
import { DomainTies } from "./domain-ties";
import { FeatureDetailRow } from "./feature-detail-row";
import { DETAIL_ID, PANEL_TITLE_ID, SELECTED_CARD_ID, transitionName } from "./feature-dom-id";
import { CloseLink } from "./layer-nav";
import { LinkRepairMarks } from "./link-repair-marks";
import { KIND_TAG, KIND_WORDS, LIT_CARD, LIT_TAG } from "./map-drawing";
import { plural } from "./plural";
import { FeatureCardsMoveContext } from "./map-go";
import { EvidenceMark, useFeatureVerdict } from "./map-verdicts";
import { KIND_ICON, ReasonSentence } from "./relation-words";
import type { PreviewEntry } from "./relation-preview";

const KICKER = "text-[11px] font-semibold uppercase tracking-wider text-muted-foreground";

/** The cards of a Feature domain's Features: one column, two, then four, packed densely so an opened row backfills. */
const SUB_GRID = "grid grid-flow-row-dense grid-cols-1 gap-3 @lg:grid-cols-2 @4xl:grid-cols-4";

const CARD =
  "relative flex h-full flex-col rounded-lg border border-border bg-card px-3 py-2.5 text-sm shadow-sm hover:border-foreground/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** The open item: a strong border, and a caret that points at what it opened below it. */
export const OPENED =
  "border-foreground ring-1 ring-foreground bg-muted/50 hover:border-foreground " +
  "after:absolute after:left-1/2 after:top-[calc(100%+7px)] after:z-10 after:size-2.5 after:-translate-x-1/2 after:rotate-45 after:border-l after:border-t after:border-foreground/70 after:bg-card after:content-['']";

function FeatureCard({
  item,
  layer,
  selected,
  relation,
}: {
  item: DomainFeature;
  layer: DomainLayer;
  selected: FeatureView | null;
  /** How the selected Feature relates to this one, when it does. */
  relation: RelatedFeatureView | null;
}) {
  const { feature, chart, pages, repair, related } = item;
  const verdict = useFeatureVerdict(feature.featureId);
  const isSelected = selected?.feature.featureId === feature.featureId;
  const kind = relation?.reasons[0]!.kind ?? null;
  const lights = layer.relatedOf[feature.featureId]!.map(
    ({ featureId, kind: of }): PreviewEntry => ({ id: featureId, kind: of, tag: KIND_TAG[of] }),
  );

  return (
    <Link
      // The selected Feature's card closes it: up one level, to its Feature domain.
      href={isSelected ? featureMapWikiUrl({ domain: layer.key }) : featureWikiUrl(feature)}
      scroll={false}
      data-feature-id={feature.featureId}
      data-related={selected ? undefined : JSON.stringify(lights)}
      // Facts of the card, apart from its words: a Feature's own name may say "State chart".
      data-links-state-chart={chart === "linked" ? "" : undefined}
      data-has-relation={related > 0 ? "" : undefined}
      data-lit={isSelected ? "source" : kind ? "related" : undefined}
      data-relation-kind={kind ?? undefined}
      data-return-focus={isSelected ? feature.featureId : undefined}
      aria-current={isSelected ? "true" : undefined}
      aria-expanded={isSelected}
      aria-controls={isSelected ? DETAIL_ID : undefined}
      title={feature.userGoal}
      className={`${CARD} ${LIT_CARD} ${isSelected ? OPENED : ""}`}
    >
      {kind && <span className={LIT_TAG}>{KIND_TAG[kind]}</span>}
      <span data-preview-tag hidden className={LIT_TAG} />
      <span className="block font-medium leading-snug">{feature.name}</span>
      <span className="mt-0.5 block truncate text-xs text-muted-foreground">{feature.actor}</span>
      {/* Two rows in every card, so no footer wraps on its own at a narrow column and a row of cards keeps one shape. */}
      <span data-card-footer className="mt-auto block space-y-1 pt-2.5 text-xs text-muted-foreground">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="flex items-center gap-1">
            <FileText className="size-3.5" aria-hidden />
            {pages}
            <span className="sr-only"> {pages === 1 ? "Page" : "Pages"}</span>
          </span>
          {chart && (
            <span className="flex items-center gap-1" data-chart-mark={chart}>
              <Waypoints className={`size-3.5 ${chart === "linked" ? "text-primary" : "opacity-60"}`} aria-hidden />
              {chart === "linked" ? "State chart" : "Chart waiting"}
            </span>
          )}
          <LinkRepairMarks repair={repair} />
        </span>
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="flex items-center gap-1">
            {related > 0 ? (
              <>
                <Link2 className="size-3.5" aria-hidden />
                {related} related
              </>
            ) : (
              "no relation"
            )}
          </span>
          {verdict && <EvidenceMark state={verdict.state} />}
        </span>
      </span>
      {/* Opens with a word: a visually hidden run is its own block to a name computation, so a leading stop would be voiced after a space. */}
      {relation && selected && (
        <span className="sr-only">
          Related to {selected.feature.name}: <ReasonSentence reasons={relation.reasons} />
        </span>
      )}
    </Link>
  );
}

/** A Feature domain nested in the open one: a card that opens it the same way. */
function NestedDomainCard({ domain }: { domain: DomainSummary }) {
  return (
    <Link
      href={featureMapWikiUrl({ domain: domain.key })}
      scroll={false}
      data-domain-key={domain.key}
      data-has-state-chart={domain.withStateChart > 0 ? "" : undefined}
      className={`${CARD} border-dashed`}
    >
      <span className="flex items-center gap-1.5 font-medium leading-snug">
        <LayoutGrid className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        {domain.name}
      </span>
      <span className="mt-0.5 block text-xs text-muted-foreground">
        Feature domain, {plural(domain.features, "Feature")}
      </span>
      {domain.peek.length > 0 && (
        <span className="mt-auto block pt-2 text-xs text-muted-foreground">
          {[...domain.peek, ...domain.rest].join(" · ")}
        </span>
      )}
    </Link>
  );
}

/**
 * One Feature domain, opened under its card across the whole grid: its
 * Features as cards, the selected one opened under its own card, then what
 * ties them together and the Features of other Feature domains they relate
 * to. While a Feature is selected, the cards of the Features related to it
 * are lit, and the rest fade: rendered here from the selection, so it needs
 * no script.
 */
export function DomainPanel({
  layer,
  selected,
  failedBindings,
  names,
}: {
  layer: DomainLayer;
  selected: FeatureView | null;
  failedBindings: readonly FailedBinding[];
  names: SharedThingNames;
}) {
  const relationOf = new Map((selected?.related ?? []).map((other) => [other.feature.featureId, other]));
  const cardsMove = useContext(FeatureCardsMoveContext);
  const parent = layer.ancestors.at(-1) ?? null;
  const charts = layer.withStateChart;

  return (
    <section
      aria-labelledby={PANEL_TITLE_ID}
      data-selection={selected ? "" : undefined}
      className="rounded-xl border border-foreground/70 bg-background px-4 py-4 shadow-sm sm:px-5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className={KICKER}>Feature domain</p>
          {/* Focused when the Feature domain opens, so a keyboard reader starts here. */}
          <h2
            id={PANEL_TITLE_ID}
            tabIndex={-1}
            className="mt-0.5 text-xl font-semibold tracking-tight outline-none sm:text-2xl"
          >
            {layer.name}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {plural(layer.count, "Feature")} · {charts} {charts === 1 ? "links" : "link"} a State chart ·{" "}
            {plural(layer.relationsInside, "relation")} between them
          </p>
        </div>
        <CloseLink href={featureMapWikiUrl({ domain: parent?.domainId ?? null })} returnFocus={layer.key} />
      </div>

      {layer.features.length === 0 && layer.children.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">No Feature is in this Feature domain.</p>
      ) : (
        <ol
          aria-label={`Features of ${layer.name}`}
          data-preview-scope
          data-previewing={selected ? "" : undefined}
          className={`group/grid mt-4 ${SUB_GRID}`}
        >
          {layer.features.map((item) => (
            <Fragment key={item.feature.featureId}>
              <li
                id={selected?.feature.featureId === item.feature.featureId ? SELECTED_CARD_ID : undefined}
                style={cardsMove ? { viewTransitionName: transitionName("feature", item.feature.featureId) } : undefined}
                className="min-w-0 scroll-mt-4"
              >
                <FeatureCard
                  item={item}
                  layer={layer}
                  selected={selected}
                  relation={relationOf.get(item.feature.featureId) ?? null}
                />
              </li>
              {selected?.feature.featureId === item.feature.featureId && (
                <li id={DETAIL_ID} style={{ viewTransitionName: transitionName("detail") }} className="col-span-full pt-1">
                  <FeatureDetailRow
                    view={selected}
                    failedBindings={failedBindings}
                    up={featureMapWikiUrl({ domain: layer.key })}
                  />
                </li>
              )}
            </Fragment>
          ))}
          {layer.children.map((child) => (
            <li key={child.key}>
              <NestedDomainCard domain={child} />
            </li>
          ))}
        </ol>
      )}

      <DomainTies layer={layer} names={names} />

      {layer.outside.length > 0 && (
        <div className="mt-5 border-t border-border pt-4">
          <p className="text-sm text-muted-foreground">Also related, in other Feature domains:</p>
          <ul className="mt-2 flex flex-wrap gap-2">
            {layer.outside.map(({ feature, domain, with: inside, kind }) => {
              const Icon = KIND_ICON[kind];
              return (
                <li key={feature.featureId} className="min-w-0">
                  <Link
                    href={featureWikiUrl(feature)}
                    data-outside-feature
                    className="inline-flex max-w-full flex-wrap items-baseline gap-x-1.5 rounded-2xl border border-border bg-card px-2.5 py-1 text-[13px] hover:border-foreground/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Icon className="size-3.5 shrink-0 self-center text-muted-foreground" aria-hidden />
                    <span className="font-medium">{feature.name}</span>
                    <span className="text-xs text-muted-foreground">
                      in {domain ? domain.name : "no Feature domain"}, with{" "}
                      {inside.map((other) => other.name).join(", ")} ({KIND_WORDS[kind]})
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}
