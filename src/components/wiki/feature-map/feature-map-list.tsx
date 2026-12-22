import { ChevronDown, ChevronRight, Waypoints } from "lucide-react";
import type { FeatureDomainId } from "@/lib/wiki/feature-map/id";
import {
  countFeatures,
  outlineFeatureMap,
  type FeatureDomainNode,
} from "@/lib/wiki/feature-map/outline";
import { linkRepairOf, linksLiveChart, type LinkStates } from "@/lib/wiki/feature-map/link-states";
import type { Feature, FeatureMap } from "@/lib/wiki/feature-map/schema";
import { featureMapWikiUrl, featureWikiUrl } from "@/lib/wiki/placement/reader-url";
import { Link } from "@/components/wiki/project-link";
import { LinkRepairMarks } from "./link-repair-marks";
import { EvidenceMark, useFeatureVerdict } from "./map-verdicts";
import { plural } from "./plural";

const COUNT = "text-xs font-normal tabular-nums text-muted-foreground";
const LIST = "divide-y divide-border overflow-hidden rounded-xl border border-border bg-card";
const ROW =
  "px-3 py-2.5 transition-colors motion-reduce:transition-none hover:bg-primary/5 focus-visible:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4";

/** Every Feature domain id inside `node`, itself included. */
function domainIdsIn(node: FeatureDomainNode): FeatureDomainId[] {
  return [node.domain.domainId, ...node.children.flatMap(domainIdsIn)];
}

function FeatureRow({ feature, states }: { feature: Feature; states: LinkStates }) {
  // Only a chart its owner Page still holds: a link that leads nowhere is a mark to repair.
  const chart = linksLiveChart(feature, states);
  const verdict = useFeatureVerdict(feature.featureId);
  return (
    <li>
      <Link
        href={featureWikiUrl(feature)}
        data-list-feature={feature.featureId}
        // A fact of the row, apart from its words: a Feature's own name may say "State chart".
        data-links-state-chart={chart ? "" : undefined}
        className={`block ${ROW}`}
      >
        <span className="flex items-center gap-2">
          <span className="min-w-0 font-medium">{feature.name}</span>
          {chart && (
            <span className="flex shrink-0 items-center gap-1 rounded border border-border px-1.5 py-px text-[11px] font-medium text-muted-foreground">
              <Waypoints className="size-3" aria-hidden />
              State chart
            </span>
          )}
          <LinkRepairMarks repair={linkRepairOf(feature, states)} />
          {verdict && (
            <span className="ml-auto shrink-0 text-xs text-muted-foreground">
              <EvidenceMark state={verdict.state} />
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
function NestedDomain({
  node,
  open,
  states,
}: {
  node: FeatureDomainNode;
  open: ReadonlySet<FeatureDomainId>;
  states: LinkStates;
}) {
  const { domainId, name } = node.domain;
  const isOpen = open.has(domainId);
  const inside = new Set(domainIdsIn(node));
  // Closing a Feature domain closes those inside it: nothing stays open unseen.
  const next = isOpen ? [...open].filter((id) => !inside.has(id)) : [...open, domainId];
  const Chevron = isOpen ? ChevronDown : ChevronRight;

  return (
    <li>
      <Link
        href={featureMapWikiUrl({ list: true, open: next })}
        scroll={false}
        aria-expanded={isOpen}
        className={`flex items-center gap-2 text-sm font-medium ${ROW}`}
      >
        <Chevron className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1">{name}</span>
        <span className={COUNT}>{plural(countFeatures(node), "Feature")}</span>
      </Link>
      {isOpen && (
        <div className="border-t border-border pb-3 pl-4 pr-3 pt-3 sm:pl-6">
          <DomainContents node={node} open={open} states={states} />
        </div>
      )}
    </li>
  );
}

function DomainContents({
  node,
  open,
  states,
}: {
  node: FeatureDomainNode;
  open: ReadonlySet<FeatureDomainId>;
  states: LinkStates;
}) {
  if (node.features.length === 0 && node.children.length === 0) {
    return <p className="text-sm text-muted-foreground">No Feature is in this Feature domain.</p>;
  }
  return (
    <ul className={LIST}>
      {node.features.map((feature) => (
        <FeatureRow key={feature.featureId} feature={feature} states={states} />
      ))}
      {node.children.map((child) => (
        <NestedDomain key={child.domain.domainId} node={child} open={open} states={states} />
      ))}
    </ul>
  );
}

/**
 * The Feature map as a list: every Feature domain with its Features on one
 * screen, in the map's order. The alternative to the grid, for a reader who
 * wants every Feature at once or reads without the cards. It holds the same
 * Features, and each row leads to the same level of the map as the
 * Feature's card does.
 */
export function FeatureMapList({
  map,
  open,
  linkStates,
}: {
  map: FeatureMap;
  open: readonly FeatureDomainId[];
  /** Where each Page and State chart link leads now. */
  linkStates: LinkStates;
}) {
  const { roots, ungrouped } = outlineFeatureMap(map);
  // Only a nested Feature domain opens and closes. A top-level one is always
  // drawn open, so it never enters the URL.
  const nested = new Set(
    map.featureDomains.filter((d) => d.parentDomainId !== null).map((d) => d.domainId),
  );
  const openNested = new Set(open.filter((id) => nested.has(id)));

  return (
    <div data-feature-list>
      {roots.map((node, index) => {
        const headingId = `feature-domain-${node.domain.domainId}`;
        return (
          <section key={node.domain.domainId} aria-labelledby={headingId} className={index > 0 ? "mt-8" : ""}>
            {/* The count sits beside the heading and not in it, so the heading's
                name is the Feature domain's name alone. */}
            <div className="mb-2 flex items-baseline gap-2">
              <h2 id={headingId} className="text-base font-semibold">
                {node.domain.name}
              </h2>
              <span className={COUNT}>{plural(countFeatures(node), "Feature")}</span>
            </div>
            <DomainContents node={node} open={openNested} states={linkStates} />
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
              <FeatureRow key={feature.featureId} feature={feature} states={linkStates} />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
