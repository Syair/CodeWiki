import { ChevronRight, LayoutGrid } from "lucide-react";
import { appLayer, domainLayer, NO_DOMAIN } from "@/lib/wiki/feature-map/layers";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import type { FailedBinding } from "@/lib/wiki/map-integrator/binding-store";
import type { FeatureMapPlace } from "@/lib/wiki/placement/reader-url";
import type { FeatureView } from "@/lib/wiki/reader/feature-view";
import { ScrollToTarget } from "@/components/wiki/scroll-to-target";
import { AppLayer } from "./app-layer";
import { DomainLayer } from "./domain-layer";
import { featureTitleDomId } from "./feature-dom-id";
import { FeatureLayer } from "./feature-layer";
import { FeatureMapList } from "./feature-map-list";
import { FeatureDomainGoneNotice } from "./feature-map-notices";
import { LayerBreadcrumb, MapFormSwitch, type Crumb } from "./layer-nav";
import { MAP_CONTAINER } from "./map-drawing";
import { plural } from "./plural";

const COUNT = "text-xs font-normal tabular-nums text-muted-foreground";
const APP: Crumb = { name: "Feature map", domain: null };
/** The top of a layer below the first, and the title a keyboard reader starts at. */
const LAYER_TOP_ID = "feature-map-layer";
const DOMAIN_TITLE_ID = "feature-map-layer-title";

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

/** Where the reader stands on the map, as the URL says it. */
type Place = Required<FeatureMapPlace>;

const FIRST_LAYER: Place = { domain: null, list: false, open: [] };

/**
 * The Feature map of one project, drawn in layers: the app as its Feature
 * domains, one Feature domain as its Features, and one Feature with what
 * explains it and what relates to it. A reader goes down by clicking and
 * never sees every Feature at once, unless they ask for the list.
 *
 * A Server Component with no state of its own. The layer and the selection
 * come from the URL, every node is a link, the layout is computed from the
 * map, and nothing here asks an Agent anything.
 */
export function FeatureMapView({
  map,
  place = FIRST_LAYER,
  selected,
  notice,
  failedBindings = [],
  generate,
}: {
  map: FeatureMap;
  place?: Place;
  /** The Feature the URL names: the map is then on that Feature's layer, whatever `place` says. */
  selected: FeatureView | null;
  /** Shown above the map: a Feature the URL named and the map does not hold, a shadowed Page. */
  notice?: React.ReactNode;
  /** The refused bindings of the selected Feature. */
  failedBindings?: readonly FailedBinding[];
  /** The action that grows the map, with its run, shown below the first layer and the list. */
  generate?: React.ReactNode;
}) {
  const opened = !selected && !place.list && place.domain !== null ? domainLayer(map, place.domain) : null;
  const domainGone = !selected && !place.list && place.domain !== null && opened === null;

  return (
    // The route's only scrollable region, so it takes a tab stop of its own
    // and can be scrolled from the keyboard (as on the Coverage dashboard).
    <div
      role="region"
      aria-label="Feature map"
      tabIndex={0}
      data-scroll-container
      className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <div
        id={LAYER_TOP_ID}
        className={`mx-auto px-4 pb-24 pt-8 sm:px-8 sm:pt-10 ${place.list && !selected ? "max-w-3xl" : "max-w-5xl"}`}
      >
        <div className={MAP_CONTAINER} data-map-layer={selected ? "feature" : place.list ? "list" : opened ? "domain" : "app"}>
          {selected ? (
            <>
              <LayerBreadcrumb
                above={[
                  APP,
                  ...(selected.domains.length > 0
                    ? selected.domains.map((domain): Crumb => ({ name: domain.name, domain: domain.domainId }))
                    : [{ name: "Not in a Feature domain", domain: NO_DOMAIN } satisfies Crumb]),
                ]}
                here={selected.feature.name}
              />
              {notice}
              <FeatureLayer view={selected} failedBindings={failedBindings} />
            </>
          ) : opened ? (
            <>
              <LayerBreadcrumb
                above={[APP, ...opened.ancestors.map((domain) => ({ name: domain.name, domain: domain.domainId }))]}
                here={opened.name}
              />
              <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
                <div>
                  <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Feature domain
                  </p>
                  {/* Focused when the layer opens, so a keyboard reader starts here. */}
                  <h1
                    id={DOMAIN_TITLE_ID}
                    tabIndex={-1}
                    className="mt-0.5 text-2xl font-semibold tracking-tight outline-none sm:text-3xl"
                  >
                    {opened.name}
                  </h1>
                </div>
                <MapFormSwitch list={false} domain={opened.key} />
              </div>
              <p className="mb-6 mt-2 text-sm text-muted-foreground">
                Pick a Feature to see its Pages, its State charts and the Features it relates to.
              </p>
              {notice}
              <DomainLayer layer={opened} />
            </>
          ) : (
            <>
              <div className="mb-2 flex items-center gap-2">
                <LayoutGrid className="size-4 text-muted-foreground" aria-hidden />
                <span className="font-mono text-xs text-muted-foreground">what this app does</span>
              </div>
              <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
                <h1 className="text-3xl font-semibold tracking-tight">Feature map</h1>
                <MapFormSwitch list={place.list} />
              </div>
              <p className="mt-3 max-w-3xl text-sm leading-relaxed">{map.appScope}</p>
              <p className="mt-2 max-w-3xl text-sm text-muted-foreground">
                {plural(map.features.length, "Feature")} in{" "}
                {plural(map.featureDomains.length, "Feature domain")}.{" "}
                {place.list
                  ? "Pick a Feature to read what it is for, then follow it to its Pages and State charts."
                  : "Pick a Feature domain to see its Features, then a Feature to reach its Pages and State charts."}
              </p>

              {domainGone && <FeatureDomainGoneNotice domain={place.domain!} />}
              {notice}

              {map.features.length === 0 ? (
                <p className="mt-8 text-sm text-muted-foreground">This Feature map lists no Feature yet.</p>
              ) : (
                <div className="mt-8">
                  {place.list ? <FeatureMapList map={map} open={place.open} /> : <AppLayer layer={appLayer(map)} />}
                </div>
              )}

              <div className="mt-8 max-w-3xl space-y-2">
                <ScopeList
                  title="What was checked"
                  items={map.checkedScope}
                  empty="The map does not say what was examined."
                />
                <ScopeList
                  title="Unknowns"
                  items={map.unknowns}
                  empty="The map records no open question."
                />
              </div>

              {generate && <div className="mt-10 max-w-3xl">{generate}</div>}
            </>
          )}
        </div>
      </div>
      {/* A layer below the first opens at its top, wherever the layer above was scrolled to. */}
      {selected ? (
        <ScrollToTarget targetId={LAYER_TOP_ID} focusId={featureTitleDomId(selected.feature.featureId)} />
      ) : opened ? (
        <ScrollToTarget key={opened.key} targetId={LAYER_TOP_ID} focusId={DOMAIN_TITLE_ID} />
      ) : null}
    </div>
  );
}
