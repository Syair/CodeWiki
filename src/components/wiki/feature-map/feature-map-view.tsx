import { ChevronRight, LayoutGrid } from "lucide-react";
import {
  domainLayer,
  mapOrientation,
  NO_DOMAIN,
  type DomainKey,
} from "@/lib/wiki/feature-map/layers";
import { ALL_LINKS_LIVE, type LinkStates } from "@/lib/wiki/feature-map/link-states";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import type { FailedBinding } from "@/lib/wiki/map-integrator/binding-store";
import { featureMapWikiUrl, type FeatureMapPlace } from "@/lib/wiki/placement/reader-url";
import type { FeatureMapFlows } from "@/lib/wiki/reader/feature-map-flow";
import type { FeatureView } from "@/lib/wiki/reader/feature-view-model";
import { InlineCode } from "@/components/wiki/inline-code";
import { AppFlowDiagram } from "./app-flow";
import { DomainFlowView } from "./domain-flow";
import { DETAIL_ID, DETAIL_TITLE_ID, PANEL_TITLE_ID } from "./feature-dom-id";
import { FeatureMapList } from "./feature-map-list";
import { FeatureDomainGoneNotice } from "./feature-map-notices";
import { LayerBreadcrumb, MapFormSwitch, type Crumb } from "./layer-nav";
import { MAP_CONTAINER } from "./map-drawing";
import { OverviewFlowView } from "./overview-flow";
import { plural } from "./plural";
import { RelationPreview } from "./relation-preview";

const COUNT = "text-xs font-normal tabular-nums text-muted-foreground";

function ScopeList({ title, items, empty }: { title: string; items: readonly string[]; empty: string }) {
  return (
    <details className="group rounded-lg border border-border">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4 [&::-webkit-details-marker]:hidden">
        <ChevronRight
          className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90"
          aria-hidden
        />
        <span className="flex-1">{title}</span>
        <span className={COUNT}>{items.length}</span>
      </summary>
      {items.length > 0 ? (
        <ul className="list-disc space-y-1 border-t border-border py-3 pl-9 pr-4 text-sm">
          {items.map((item, index) => (
            <li key={index}>{item}</li>
          ))}
        </ul>
      ) : (
        <p className="border-t border-border px-4 py-3 text-sm text-muted-foreground">{empty}</p>
      )}
    </details>
  );
}

/** "of A", "of A or of B", "of A, of B or of C". */
function ofEach(names: readonly string[]): string {
  const each = names.map((name) => `of ${name}`);
  return each.length > 1 ? `${each.slice(0, -1).join(", ")} or ${each.at(-1)}` : (each[0] ?? "");
}

/** The first level's one line on the whole map: how much of it relates, and where nothing does. */
function orientation(map: FeatureMap, states: LinkStates): string {
  const { related, alone, quietDomains } = mapOrientation(map, states);
  const total = map.features.length;
  const head = `${plural(total, "Feature")} in ${plural(map.featureDomains.length, "Feature domain")}.`;
  if (related === 0) return `${head} None of them relates to another Feature yet.`;
  const who = related === total ? (total === 2 ? "Both" : "All of them") : `${related} of them`;
  const quiet =
    quietDomains.length > 0 ? `, and no Feature ${ofEach(quietDomains)} relates to any other` : "";
  const rest = alone > 0 ? `; ${alone} ${alone === 1 ? "relates" : "relate"} to nothing yet${quiet}` : quiet;
  return `${head} ${who} relate to another Feature, because one hands over to another or they share a State chart, a Page or a source file${rest}.`;
}

/**
 * What an arrow and a dashed box are. A picture of what the words say. The
 * overview frames each Feature domain instead, so it has no dashed box for one.
 */
function Legend({ overview }: { overview: boolean }) {
  return (
    <ul aria-hidden className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1.5 text-xs text-muted-foreground">
      <li className="flex items-center gap-1.5">
        <svg width="28" height="8" className="stroke-muted-foreground fill-muted-foreground">
          <path d="M1 4 H21" strokeWidth="1.5" fill="none" />
          <polygon points="27,4 20,0.5 20,7.5" stroke="none" />
        </svg>
        hand-over: the user goes on to the Feature it points at
      </li>
      {!overview && (
        <li className="flex items-center gap-1.5">
          <span className="inline-block h-3 w-5 rounded-sm border border-dashed border-muted-foreground/60" />
          another Feature domain
        </li>
      )}
    </ul>
  );
}

/** Where the reader stands on the map, as the URL says it. */
type Place = Required<FeatureMapPlace>;

const FIRST_LEVEL: Place = { domain: null, list: false, overview: false, open: [] };
const APP: Crumb = { name: "Feature map", domain: null };

/**
 * The Feature map of one project, as a flow of hand-overs that opens one
 * level at a time: the app as its Feature domains with the hand-overs that
 * cross between them, one Feature domain as the flow of its Features, and
 * one Feature selected in it, read in the panel beside the flow. An arrow is
 * a hand-over and nothing else; the other relations are said in words on the
 * Feature. A narrow screen reads the same Features in the list form.
 *
 * It has no state of its own: what is open and selected is the stop
 * feature-map-navigator.tsx holds, which is always the one the URL names.
 * Every box is a link with the URL of its stop, the layout was computed on
 * the server from the map (feature-map-flow.ts), and nothing here asks an
 * Agent anything.
 */
export function FeatureMapView({
  map,
  place = FIRST_LEVEL,
  selected,
  openedFrom = null,
  notice,
  failedBindings = [],
  generate,
  flows,
  linkStates = ALL_LINKS_LIVE,
}: {
  map: FeatureMap;
  place?: Place;
  /** The Feature the URL names: its Feature domain is then open, whatever `place` says. */
  selected: FeatureView | null;
  /** The list this Feature was opened from, which closing it returns to; its Feature domain otherwise. */
  openedFrom?: Place | null;
  /** Shown above the map: a Feature the URL named and the map does not hold, a shadowed Page. */
  notice?: React.ReactNode;
  /** The refused bindings of the selected Feature. */
  failedBindings?: readonly FailedBinding[];
  /** The action that grows the map, with its run, shown below the first level and the list. */
  generate?: React.ReactNode;
  /** Every level of the flow diagram, laid out for this request. */
  flows: FeatureMapFlows;
  /** Where each Page and State chart link leads now; without it every link reads as live. */
  linkStates?: LinkStates;
}) {
  const list = !selected && place.list;
  // The overview keeps a Feature selected in it: it opens no Feature domain.
  const overview = place.overview && !place.list;
  const openKey: DomainKey | null = overview
    ? null
    : selected
      ? (selected.domains.at(-1)?.domainId ?? NO_DOMAIN)
      : list
        ? null
        : place.domain;
  const open = openKey === null ? null : domainLayer(map, openKey, linkStates);
  const domainGone = !selected && !list && !overview && place.domain !== null && open === null;
  const parent = open?.ancestors.at(-1)?.domainId ?? null;

  // Each crumb returns focus to the card the reader went down through from it.
  const path = open ? [...open.ancestors.map((domain) => domain.domainId), open.key] : [];
  const above: Crumb[] = open
    ? [
        { ...APP, returnFocus: open.root },
        ...open.ancestors.map((domain, index): Crumb => ({
          name: domain.name,
          domain: domain.domainId,
          returnFocus: path[index + 1],
        })),
      ]
    : [];
  const level = selected
    ? `feature ${selected.feature.featureId}${overview ? " overview" : ""}`
    : open
      ? `domain ${open.key}`
      : list
        ? "list"
        : overview
          ? "overview"
          : "map";

  return (
    // The route's only scrollable region, so it takes a tab stop of its own
    // and can be scrolled from the keyboard (as on the Coverage dashboard).
    <div
      role="region"
      aria-label="Feature map"
      tabIndex={0}
      data-scroll-container
      data-relation-root
      className="min-h-0 flex-1 overflow-y-auto md:[scrollbar-gutter:stable] outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      {/* transition-none: the reduced-motion floor in globals.css gives every
          element a 0.01ms transition, and the width would still be the list's
          when an opened Feature is measured and scrolled to. */}
      <div className={`mx-auto transition-none px-4 pb-24 pt-8 sm:px-8 sm:pt-10 ${list ? "max-w-3xl" : "max-w-[99rem] md:px-5 md:pt-6"}`}>
        <div className={MAP_CONTAINER}>
          <div className="mb-2 flex items-center gap-2">
            <LayoutGrid className="size-4 text-muted-foreground" aria-hidden />
            <span className="font-mono text-xs text-muted-foreground">what this app does</span>
          </div>
          <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
            <h1 className="text-3xl font-semibold tracking-tight">Feature map</h1>
            <MapFormSwitch form={list ? "list" : overview ? "overview" : "map"} domain={open?.key ?? null} />
          </div>

          {open ? (
            <div className="mt-3">
              <LayerBreadcrumb
                above={
                  selected
                    ? [...above, { name: open.name, domain: open.key, returnFocus: selected.feature.featureId }]
                    : above
                }
                here={selected ? selected.feature.name : open.name}
              />
            </div>
          ) : (
            <>
              <p className="mt-3 max-w-3xl text-sm leading-relaxed"><InlineCode text={map.appScope} /></p>
              <p className="mb-5 mt-2 max-w-3xl text-sm text-muted-foreground">
                {orientation(map, linkStates)}{" "}
                {list
                  ? "Pick a Feature to read what it is for, then follow it to its Pages and State charts."
                  : overview ? (
                      <span className="hidden md:inline">
                        Every hand-over of the map at once, each Feature domain in its frame. Pick a Feature to light
                        every path through it.
                      </span>
                    ) : (
                      <span className="hidden md:inline">
                        Each arrow is a hand-over: where the user goes on to. Open a Feature domain to see the flow of
                        its Features; pick a Feature to read it.
                      </span>
                    )}
              </p>
            </>
          )}

          {domainGone && <FeatureDomainGoneNotice domain={place.domain!} />}
          {notice}

          {map.features.length === 0 ? (
            <p className="mt-8 text-sm text-muted-foreground">This Feature map lists no Feature yet.</p>
          ) : list ? (
            <div className="mt-8">
              <FeatureMapList map={map} open={place.open} linkStates={linkStates} />
            </div>
          ) : (
            <div className={open ? "mt-2" : "mt-5"}>
              {overview ? (
                <OverviewFlowView laid={flows.overview} selected={selected} failedBindings={failedBindings} />
              ) : open && flows.domains[open.key] ? (
                <DomainFlowView
                  key={open.key}
                  laid={flows.domains[open.key]!}
                  selected={selected}
                  up={openedFrom ? featureMapWikiUrl(openedFrom) : undefined}
                  failedBindings={failedBindings}
                />
              ) : (
                <div className="hidden md:block">
                  <AppFlowDiagram laid={flows.app} />
                </div>
              )}
              {!selected && (
                <div className="mt-4 md:hidden">
                  <FeatureMapList map={map} open={[]} linkStates={linkStates} />
                </div>
              )}
              <div className="hidden md:block">
                <Legend overview={overview} />
              </div>
            </div>
          )}

          {!open && (
            <>
              <div className="mt-8 max-w-3xl space-y-2">
                <ScopeList
                  title="What was checked"
                  items={map.checkedScope}
                  empty="The map does not say what was examined."
                />
                <ScopeList title="Unknowns" items={map.unknowns} empty="The map records no open question." />
                {map.unknownReviews && map.unknownReviews.length > 0 && (
                  <details className="text-xs [overflow-wrap:anywhere]">
                    <summary className="cursor-pointer font-medium">Question history ({map.unknownReviews.length})</summary>
                    <ul className="mt-2 space-y-3">
                      {map.unknownReviews.map((entry) => (
                        <li key={entry.question}>
                          <strong>{entry.question}</strong>
                          <p>{entry.action === "merge" ? `Merged into “${entry.into}”` : "Resolved"}</p>
                          <p className="text-muted-foreground">{entry.reason}</p>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
              {generate && <div className="mt-10 max-w-3xl">{generate}</div>}
            </>
          )}
        </div>
      </div>
      <RelationPreview
        level={level}
        opened={openedFrom !== null}
        up={
          selected && overview
            ? featureMapWikiUrl({ overview: true })
            : selected && open
              ? featureMapWikiUrl(openedFrom ?? { domain: open.key })
              : open
                ? featureMapWikiUrl({ domain: parent })
                : null
        }
        from={selected && (open || overview) ? selected.feature.featureId : (open?.key ?? null)}
        arrival={
          selected && (open || overview)
            ? { scrollId: DETAIL_ID, focusId: DETAIL_TITLE_ID, block: "nearest" }
            : open
              ? { scrollId: PANEL_TITLE_ID, focusId: PANEL_TITLE_ID, block: "nearest" }
              : null
        }
      />
    </div>
  );
}
