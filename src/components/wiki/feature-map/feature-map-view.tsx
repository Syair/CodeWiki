import { ChevronDown, ChevronRight, LayoutGrid, Waypoints } from "lucide-react";
import { featureMapWikiUrl, featureWikiUrl } from "@/lib/wiki/placement/reader-url";
import type { FeatureDomainId } from "@/lib/wiki/feature-map/id";
import {
  chartLinksOf,
  countFeatures,
  outlineFeatureMap,
  type FeatureDomainNode,
} from "@/lib/wiki/feature-map/outline";
import type { Feature, FeatureMap } from "@/lib/wiki/feature-map/schema";
import type { FailedBinding } from "@/lib/wiki/map-integrator/binding-store";
import type { FeatureView } from "@/lib/wiki/reader/feature-view";
import { Link } from "@/components/wiki/project-link";
import { FeatureDetail } from "./feature-detail";
import { featureDomId, featureTitleDomId } from "./feature-dom-id";
import { ScrollToTarget } from "@/components/wiki/scroll-to-target";

const COUNT = "text-xs font-normal tabular-nums text-muted-foreground";
const LIST = "divide-y divide-border overflow-hidden rounded-lg border border-border";

/** What every row needs to build its links: the open Feature domains and the selection. */
type MapState = {
  /** The nested Feature domains drawn open: the URL's, plus those around the selection. */
  open: ReadonlySet<FeatureDomainId>;
  selected: FeatureView | null;
  failedBindings: readonly FailedBinding[];
};

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** Every Feature domain id inside `node`, itself included. */
function domainIdsIn(node: FeatureDomainNode): FeatureDomainId[] {
  return [node.domain.domainId, ...node.children.flatMap(domainIdsIn)];
}

function FeatureRow({ feature, state }: { feature: Feature; state: MapState }) {
  const open = [...state.open];
  if (state.selected?.feature.featureId === feature.featureId) {
    return (
      <li
        id={featureDomId(feature.featureId)}
        data-selected-feature
        className="scroll-mt-12 bg-primary/[0.06]"
      >
        <FeatureDetail
          view={state.selected}
          titleId={featureTitleDomId(feature.featureId)}
          closeHref={featureMapWikiUrl(open)}
          failedBindings={state.failedBindings}
        />
      </li>
    );
  }
  const charts = chartLinksOf(feature).length;
  return (
    <li>
      {/* `scroll={false}`: selecting keeps the reader where they are on the
          map, and the view then brings the selected Feature into view. */}
      <Link
        href={featureWikiUrl(feature, open)}
        scroll={false}
        // A fact of the row, apart from its words: a Feature's own name may say "State chart".
        data-links-state-chart={charts > 0 ? "" : undefined}
        className="block px-3 py-2.5 transition-colors hover:bg-primary/5 focus-visible:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4"
      >
        <span className="flex items-center gap-2">
          <span className="min-w-0 font-medium">{feature.name}</span>
          {charts > 0 && (
            <span className="flex shrink-0 items-center gap-1 rounded border border-border px-1.5 py-px text-[11px] font-medium text-muted-foreground">
              <Waypoints className="size-3" aria-hidden />
              State chart
            </span>
          )}
        </span>
        <span className="mt-0.5 block text-sm text-muted-foreground">{feature.userGoal}</span>
      </Link>
    </li>
  );
}

/**
 * A Feature domain inside another, as a row that opens and closes. The row
 * is a link: what is open is part of the URL, so the back button undoes it
 * and no script is needed to expand anything.
 */
function NestedDomain({ node, state }: { node: FeatureDomainNode; state: MapState }) {
  const { domainId, name } = node.domain;
  const isOpen = state.open.has(domainId);
  const inside = new Set(domainIdsIn(node));
  const rest = [...state.open].filter((id) => !inside.has(id));
  const selectedHere =
    state.selected !== null && state.selected.domains.some((d) => d.domainId === domainId);
  // Closing the Feature domain that holds the selected Feature closes the
  // Feature with it: a selection nobody can see is not one.
  const href = !isOpen
    ? state.selected
      ? featureWikiUrl(state.selected.feature, [...state.open, domainId])
      : featureMapWikiUrl([...state.open, domainId])
    : state.selected && !selectedHere
      ? featureWikiUrl(state.selected.feature, rest)
      : featureMapWikiUrl(rest);
  const Chevron = isOpen ? ChevronDown : ChevronRight;

  return (
    <li>
      <Link
        href={href}
        scroll={false}
        aria-expanded={isOpen}
        className="flex items-center gap-2 px-3 py-2.5 text-sm font-medium transition-colors hover:bg-primary/5 focus-visible:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4"
      >
        <Chevron className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1">{name}</span>
        <span className={COUNT}>{plural(countFeatures(node), "Feature")}</span>
      </Link>
      {isOpen && (
        <div className="border-t border-border pb-3 pl-4 pr-3 pt-3 sm:pl-6">
          <DomainContents node={node} state={state} />
        </div>
      )}
    </li>
  );
}

function DomainContents({ node, state }: { node: FeatureDomainNode; state: MapState }) {
  if (node.features.length === 0 && node.children.length === 0) {
    return <p className="text-sm text-muted-foreground">No Feature is in this Feature domain.</p>;
  }
  return (
    <ul className={LIST}>
      {node.features.map((feature) => (
        <FeatureRow key={feature.featureId} feature={feature} state={state} />
      ))}
      {node.children.map((child) => (
        <NestedDomain key={child.domain.domainId} node={child} state={state} />
      ))}
    </ul>
  );
}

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

/**
 * The Feature map of one project: its Feature domains with their Features,
 * and one Feature read in place when the URL selects it.
 *
 * A Server Component with no state of its own. What is open and what is
 * selected come from the URL, every row is a link, and nothing here asks an
 * Agent anything.
 */
export function FeatureMapView({
  map,
  open,
  selected,
  notice,
  failedBindings = [],
  generate,
}: {
  map: FeatureMap;
  /** The nested Feature domains the URL keeps open. */
  open: readonly FeatureDomainId[];
  selected: FeatureView | null;
  /** Shown above the map: a Feature the URL named and the map does not hold, a shadowed Page. */
  notice?: React.ReactNode;
  /** The refused bindings of the selected Feature. */
  failedBindings?: readonly FailedBinding[];
  /** The action that grows the map, with its run, shown below the map. */
  generate?: React.ReactNode;
}) {
  const { roots, ungrouped } = outlineFeatureMap(map);
  // Only a nested Feature domain opens and closes. A top-level one is always
  // drawn open, so it never enters the URL.
  const nested = new Set(
    map.featureDomains.filter((d) => d.parentDomainId !== null).map((d) => d.domainId),
  );
  const state: MapState = {
    open: new Set(
      [
        ...open,
        // A selected Feature is always visible, whatever the URL keeps open.
        ...(selected?.domains.map((domain) => domain.domainId) ?? []),
      ].filter((id) => nested.has(id)),
    ),
    selected,
    failedBindings,
  };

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
      <div className="mx-auto max-w-3xl px-4 pb-24 pt-8 sm:px-8 sm:pt-10">
        <div className="mb-2 flex items-center gap-2">
          <LayoutGrid className="size-4 text-muted-foreground" aria-hidden />
          <span className="font-mono text-xs text-muted-foreground">what this app does</span>
        </div>
        <h1 className="text-3xl font-semibold tracking-tight">Feature map</h1>
        <p className="mt-3 text-sm leading-relaxed">{map.appScope}</p>
        <p className="mt-2 text-sm text-muted-foreground">
          {plural(map.features.length, "Feature")} in{" "}
          {plural(map.featureDomains.length, "Feature domain")}. Pick a Feature to read what it
          is for, then follow it to its Pages and State charts.
        </p>

        <div className="mt-5 space-y-2">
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

        {notice}

        {roots.map((node) => {
          const headingId = `feature-domain-${node.domain.domainId}`;
          return (
            <section key={node.domain.domainId} aria-labelledby={headingId} className="mt-8">
              {/* The count sits beside the heading and not in it, so the heading's
                  name is the Feature domain's name alone. */}
              <div className="mb-2 flex items-baseline gap-2">
                <h2 id={headingId} className="text-base font-semibold">
                  {node.domain.name}
                </h2>
                <span className={COUNT}>{plural(countFeatures(node), "Feature")}</span>
              </div>
              <DomainContents node={node} state={state} />
            </section>
          );
        })}

        {ungrouped.length > 0 && (
          <section aria-labelledby="feature-domain-none" className="mt-8">
            <div className="mb-2 flex items-baseline gap-2">
              <h2 id="feature-domain-none" className="text-base font-semibold">
                Not in a Feature domain
              </h2>
              <span className={COUNT}>{plural(ungrouped.length, "Feature")}</span>
            </div>
            <ul className={LIST}>
              {ungrouped.map((feature) => (
                <FeatureRow key={feature.featureId} feature={feature} state={state} />
              ))}
            </ul>
          </section>
        )}

        {map.features.length === 0 && (
          <p className="mt-8 text-sm text-muted-foreground">This Feature map lists no Feature yet.</p>
        )}

        {generate && <div className="mt-10">{generate}</div>}
      </div>
      {selected && (
        <ScrollToTarget
          targetId={featureDomId(selected.feature.featureId)}
          focusId={featureTitleDomId(selected.feature.featureId)}
        />
      )}
    </div>
  );
}
