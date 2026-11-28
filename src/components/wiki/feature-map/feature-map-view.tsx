import { ChevronRight, LayoutGrid, Waypoints } from "lucide-react";
import {
  appLayer,
  domainLayer,
  mapOrientation,
  NO_DOMAIN,
  type DomainKey,
} from "@/lib/wiki/feature-map/layers";
import { ALL_LINKS_LIVE, type LinkStates } from "@/lib/wiki/feature-map/link-states";
import { RELATION_KINDS } from "@/lib/wiki/feature-map/relations";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import type { FailedBinding } from "@/lib/wiki/map-integrator/binding-store";
import { featureMapWikiUrl, type FeatureMapPlace } from "@/lib/wiki/placement/reader-url";
import { NO_NAMES, type FeatureView, type SharedThingNames } from "@/lib/wiki/reader/feature-view-model";
import { DomainGrid } from "./domain-grid";
import { DETAIL_TITLE_ID, OPEN_CARD_ID, PANEL_TITLE_ID, SELECTED_CARD_ID } from "./feature-dom-id";
import { FeatureMapList } from "./feature-map-list";
import { FeatureDomainGoneNotice } from "./feature-map-notices";
import { LayerBreadcrumb, MapFormSwitch, type Crumb } from "./layer-nav";
import { KIND_NOTE, KIND_TAG, KindSample, MAP_CONTAINER } from "./map-drawing";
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

/** The kinds of relation and the State chart mark, as the cards show them. A picture of what the words say. */
function Legend() {
  return (
    <ul
      aria-hidden
      className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-1.5 text-xs text-muted-foreground"
    >
      {RELATION_KINDS.map((kind) => (
        <li key={kind} className="flex items-center gap-1.5">
          <KindSample kind={kind} />
          {KIND_TAG[kind]}: {KIND_NOTE[kind]}
        </li>
      ))}
      <li className="flex items-center gap-1.5">
        <Waypoints className="size-3.5 text-primary" />
        links a State chart
      </li>
    </ul>
  );
}

/** Where the reader stands on the map, as the URL says it. */
type Place = Required<FeatureMapPlace>;

const FIRST_LEVEL: Place = { domain: null, list: false, open: [] };
const APP: Crumb = { name: "Feature map", domain: null };

/**
 * The Feature map of one project, as a grid that opens in place one level
 * at a time: the app as its Feature domains, one Feature domain opened under
 * its card as its Features, and one Feature opened under its own card with
 * what explains it and what relates to it. The three levels are one tree,
 * so going down or up changes what is open and nothing moves away.
 *
 * It has no state of its own: what is open and selected is the stop
 * feature-map-navigator.tsx holds, which is always the one the URL names, and
 * relation-preview.tsx only previews relations under the pointer or focus and
 * never holds the selection. Every card is a link with the URL of its stop,
 * the layout is the map's order, and nothing here asks an Agent anything.
 */
export function FeatureMapView({
  map,
  place = FIRST_LEVEL,
  selected,
  notice,
  failedBindings = [],
  generate,
  names = NO_NAMES,
  linkStates = ALL_LINKS_LIVE,
}: {
  map: FeatureMap;
  place?: Place;
  /** The Feature the URL names: its Feature domain is then open, whatever `place` says. */
  selected: FeatureView | null;
  /** Shown above the map: a Feature the URL named and the map does not hold, a shadowed Page. */
  notice?: React.ReactNode;
  /** The refused bindings of the selected Feature. */
  failedBindings?: readonly FailedBinding[];
  /** The action that grows the map, with its run, shown below the first level and the list. */
  generate?: React.ReactNode;
  /** What the wiki calls the Pages and State charts an open Feature domain's Features share. */
  names?: SharedThingNames;
  /** Where each Page and State chart link leads now; without it every link reads as live. */
  linkStates?: LinkStates;
}) {
  const list = !selected && place.list;
  const openKey: DomainKey | null = selected
    ? (selected.domains.at(-1)?.domainId ?? NO_DOMAIN)
    : list
      ? null
      : place.domain;
  const open = openKey === null ? null : domainLayer(map, openKey, linkStates);
  const domainGone = !selected && !list && place.domain !== null && open === null;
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
  const level = selected ? `feature ${selected.feature.featureId}` : open ? `domain ${open.key}` : list ? "list" : "map";

  return (
    // The route's only scrollable region, so it takes a tab stop of its own
    // and can be scrolled from the keyboard (as on the Coverage dashboard).
    <div
      role="region"
      aria-label="Feature map"
      tabIndex={0}
      data-scroll-container
      data-relation-root
      className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <div className={`mx-auto px-4 pb-24 pt-8 sm:px-8 sm:pt-10 ${list ? "max-w-3xl" : "max-w-5xl"}`}>
        <div className={MAP_CONTAINER}>
          <div className="mb-2 flex items-center gap-2">
            <LayoutGrid className="size-4 text-muted-foreground" aria-hidden />
            <span className="font-mono text-xs text-muted-foreground">what this app does</span>
          </div>
          <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
            <h1 className="text-3xl font-semibold tracking-tight">Feature map</h1>
            <MapFormSwitch list={list} domain={open?.key ?? null} />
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
              <p className="mt-3 max-w-3xl text-sm leading-relaxed">{map.appScope}</p>
              <p className="mt-2 max-w-3xl text-sm text-muted-foreground">
                {orientation(map, linkStates)}{" "}
                {list
                  ? "Pick a Feature to read what it is for, then follow it to its Pages and State charts."
                  : "Open a Feature domain to see its Features where it stands; pick a Feature to see what explains it, and which Features relate to it and why."}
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
            <div className={open ? "mt-2" : "mt-8"}>
              <DomainGrid
                domains={appLayer(map, linkStates).domains}
                open={open}
                selected={open ? selected : null}
                failedBindings={failedBindings}
                names={names}
              />
              <Legend />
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
              </div>
              {generate && <div className="mt-10 max-w-3xl">{generate}</div>}
            </>
          )}
        </div>
      </div>
      <RelationPreview
        level={level}
        up={
          selected && open
            ? featureMapWikiUrl({ domain: open.key })
            : open
              ? featureMapWikiUrl({ domain: parent })
              : null
        }
        from={selected && open ? selected.feature.featureId : (open?.key ?? null)}
        arrival={
          selected && open
            ? { scrollId: SELECTED_CARD_ID, focusId: DETAIL_TITLE_ID, block: "start" }
            : open
              ? { scrollId: OPEN_CARD_ID, focusId: PANEL_TITLE_ID, block: "nearest" }
              : null
        }
      />
    </div>
  );
}
