import { Fragment } from "react";
import { Link2, Waypoints } from "lucide-react";
import { NO_DOMAIN, type DomainKey, type DomainLayer, type DomainSummary } from "@/lib/wiki/feature-map/layers";
import type { FailedBinding } from "@/lib/wiki/map-integrator/binding-store";
import { featureMapWikiUrl } from "@/lib/wiki/placement/reader-url";
import type { FeatureView, SharedThingNames } from "@/lib/wiki/reader/feature-view-model";
import { Link } from "@/components/wiki/project-link";
import { DomainPanel, OPENED } from "./domain-panel";
import { OPEN_CARD_ID, PANEL_ID, transitionName } from "./feature-dom-id";
import { KIND_WORDS } from "./map-drawing";
import { EvidenceCounts } from "./map-verdicts";
import { plural } from "./plural";
import { listed } from "./relation-words";
import type { PreviewEntry } from "./relation-preview";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
/**
 * What a card says of its relation to the open or the previewed one. It sits
 * on the card's top edge, as a Feature card's kind tag does, so showing it
 * never takes room from the card's name and nothing on the card moves.
 */
const BADGE =
  "absolute -top-2.5 right-3 z-10 rounded-full border border-primary/40 bg-background px-1.5 py-px text-[11px] font-medium leading-tight text-primary shadow-sm";
/** Lit under the pointer when the card under it relates to this one (relation-preview.tsx). */
const PREVIEW_LIT = "data-[preview=related]:border-primary/50 data-[preview=related]:bg-primary/[0.05]";
/**
 * A first-level card's four parts (name, counts, Feature names, footer) as
 * rows of the grid itself, so the cards of one grid row share each part's
 * height and their footers start on one line however long the names run.
 */
const CARD_ROWS = "row-span-4 grid grid-rows-subgrid gap-y-0";

/** The first level's card of one Feature domain: its Features, every one by name, and where it relates. */
function DomainCard({ domain }: { domain: DomainSummary }) {
  const { neighbours } = domain;
  const lights = neighbours.map(
    ({ key, pairs }): PreviewEntry => ({ id: key, kind: "domain", tag: plural(pairs, "relation") }),
  );
  return (
    <Link
      href={featureMapWikiUrl({ domain: domain.key })}
      scroll={false}
      data-domain-key={domain.key}
      data-related={JSON.stringify(lights)}
      // Facts of the card, apart from its words: a journey that needs a State chart starts here.
      data-has-state-chart={domain.withStateChart > 0 ? "" : undefined}
      data-has-relation={neighbours.length > 0 ? "" : undefined}
      aria-expanded={false}
      className={`relative ${CARD_ROWS} rounded-xl border border-border bg-card px-4 py-3.5 text-sm shadow-sm transition-colors hover:border-foreground/40 ${PREVIEW_LIT} ${FOCUS}`}
    >
      <span data-preview-tag hidden className={BADGE} />
      <span className="text-[15px] font-semibold leading-snug">{domain.name}</span>
      <span className="mt-0.5 text-xs text-muted-foreground">
        {plural(domain.features, "Feature")} · {plural(domain.relationsInside, "relation")} inside
      </span>
      {/* Every Feature by name, at every width: the most related first, then the rest in small text. */}
      <span className="mt-3 block">
        {domain.peek.map((name, index) => (
          <span key={index} className="flex gap-2 py-px leading-snug">
            <span aria-hidden className="mt-[0.45rem] size-1 shrink-0 rounded-[1px] bg-muted-foreground/50" />
            {name}
          </span>
        ))}
        {domain.rest.length > 0 && (
          <span className="mt-1.5 block text-xs leading-relaxed text-muted-foreground">
            <span className="font-medium text-foreground/80">+ {domain.rest.length} more:</span>{" "}
            {domain.rest.join(" · ")}
          </span>
        )}
      </span>
      <span className="block pt-4">
        <span className="block space-y-1 border-t border-border pt-3 text-xs text-muted-foreground">
          <span className="flex gap-1.5">
            <Waypoints
              className={`mt-px size-3.5 shrink-0 ${domain.withStateChart > 0 ? "text-primary" : ""}`}
              aria-hidden
            />
            {domain.withStateChart > 0
              ? `${domain.withStateChart} ${domain.withStateChart === 1 ? "links" : "link"} a State chart`
              : "No State chart yet"}
          </span>
          <span className="flex gap-1.5">
            <Link2 className="mt-px size-3.5 shrink-0" aria-hidden />
            <span>
              {neighbours.length > 0 ? (
                <>
                  Related to Features in{" "}
                  {listed(
                    neighbours.map((other) => (
                      <>
                        <b className="font-medium text-foreground">{other.name}</b>{" "}
                        {/* One run for each reader: a visually hidden piece is its own block to a name computation, so one spliced into the brackets is voiced with stray spaces. */}
                        <span aria-hidden>({KIND_WORDS[other.kind]})</span>
                        <span className="sr-only">
                          ({KIND_WORDS[other.kind]}, {plural(other.pairs, "pair")} of Features)
                        </span>
                      </>
                    )),
                  )}
                </>
              ) : (
                "No relation to another Feature domain"
              )}
            </span>
          </span>
          <EvidenceCounts featureIds={domain.featureIds} />
        </span>
      </span>
    </Link>
  );
}

/** A Feature domain's card while one is open: its name and its count, and what relates it to what is open. */
function DomainChip({ domain, open, badge }: { domain: DomainSummary; open: boolean; badge: string | null }) {
  return (
    <Link
      // The open card closes it: up to the first level.
      href={featureMapWikiUrl({ domain: open ? null : domain.key })}
      scroll={false}
      data-domain-key={domain.key}
      data-has-state-chart={domain.withStateChart > 0 ? "" : undefined}
      data-return-focus={open ? domain.key : undefined}
      aria-expanded={open}
      aria-controls={open ? PANEL_ID : undefined}
      className={`relative flex h-full items-center gap-2 rounded-lg border bg-card px-3 py-2 text-sm shadow-sm transition-colors hover:border-foreground/40 ${FOCUS} ${
        open ? `font-semibold ${OPENED}` : badge ? "border-primary/40 bg-primary/[0.05]" : "border-border"
      }`}
    >
      {badge && <span className={BADGE}>{badge}</span>}
      <span className="min-w-0 flex-1 leading-snug">{domain.name}</span>
      <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground">
        {domain.features}
        <span className="sr-only"> {domain.features === 1 ? "Feature" : "Features"}</span>
      </span>
    </Link>
  );
}

/** What each other card says while a Feature domain or a Feature is open: how it relates to that. */
function badges(open: DomainLayer, selected: FeatureView | null): Map<DomainKey, string> {
  const said = new Map<DomainKey, string>();
  if (selected) {
    const counts = new Map<DomainKey, number>();
    for (const other of selected.related) {
      const key = other.domains[0]?.domainId ?? NO_DOMAIN;
      if (key !== open.root) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    for (const [key, count] of counts) said.set(key, `${count} related`);
  } else {
    for (const { key, pairs } of open.neighbours) said.set(key, plural(pairs, "relation"));
  }
  return said;
}

/**
 * The Feature domains as one grid of cards in the map's order. With one
 * open, every card shrinks to a chip in its place, and the open one's panel
 * follows it in the document across the whole grid: the grid packs densely,
 * so the panel takes the next row and the rest of the open card's row
 * backfills, at any number of columns.
 */
export function DomainGrid({
  domains,
  open,
  selected,
  failedBindings,
  names,
}: {
  domains: readonly DomainSummary[];
  open: DomainLayer | null;
  selected: FeatureView | null;
  failedBindings: readonly FailedBinding[];
  names: SharedThingNames;
}) {
  const said = open ? badges(open, selected) : new Map<DomainKey, string>();
  return (
    <ol
      aria-label="Feature domains"
      data-preview-scope
      className={`grid grid-flow-row-dense gap-3 ${open ? "grid-cols-2 @4xl:grid-cols-4" : "grid-cols-1 @lg:grid-cols-2 @4xl:grid-cols-4"}`}
    >
      {domains.map((domain) => (
        <Fragment key={domain.key}>
          <li
            id={open?.root === domain.key ? OPEN_CARD_ID : undefined}
            style={{ viewTransitionName: transitionName("domain", domain.key) }}
            className={`min-w-0 scroll-mt-4 ${open ? "" : CARD_ROWS}`}
          >
            {open ? (
              <DomainChip domain={domain} open={domain.key === open.root} badge={said.get(domain.key) ?? null} />
            ) : (
              <DomainCard domain={domain} />
            )}
          </li>
          {open && domain.key === open.root && (
            <li id={PANEL_ID} style={{ viewTransitionName: transitionName("panel") }} className="col-span-full pt-1">
              <DomainPanel layer={open} selected={selected} failedBindings={failedBindings} names={names} />
            </li>
          )}
        </Fragment>
      ))}
    </ol>
  );
}
