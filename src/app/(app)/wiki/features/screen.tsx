import { judgeMap } from "@/lib/drift/map-verdict";
import type { FeatureMapLoad } from "@/lib/wiki/feature-map/load";
import type { FeatureId } from "@/lib/wiki/feature-map/id";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import { findFeature, findRetiredFeature } from "@/lib/wiki/feature-map/outline";
import { readFailedBindings } from "@/lib/wiki/map-integrator/binding-store";
import { findOffTrunkFeatures } from "@/lib/wiki/map-integrator/evidence-recapture";
import { parseFrontmatterScalars } from "@/lib/wiki/page/frontmatter";
import { pageUrl, type PageSearchParams } from "@/lib/wiki/page/page-url";
import { openEvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import { readFeatureMapPlace } from "@/lib/wiki/placement/reader-url";
import { indexWikiPages, resolveLinks } from "@/lib/wiki/reader/feature-view";
import { layOutFeatureMapFlows } from "@/lib/wiki/reader/feature-map-flow";
import { linkStatesOf } from "@/lib/wiki/reader/feature-view-model";
import { PAGE_FILE_EXTENSION } from "@/lib/wiki/store/layout";
import { readPageSuccessors } from "@/lib/wiki/store/page-successors";
import { effectiveWikiLabelBase } from "@/lib/wiki/store/page-location-server";
import { isRouteShadowedSlug } from "@/lib/wiki/store/read";
import { loadWikiPagesCached } from "@/lib/wiki/store/wiki-index";
import { resolveCrossProjectLinks, withWorkspaceHandOvers } from "@/lib/wiki/workspace/hand-overs";
import type { LoadedPage } from "@/lib/wiki/store/wiki-pages";
import { FeatureGoneNotice, ShadowedPageNotice } from "@/components/wiki/feature-map/feature-map-notices";
import { FeatureMapUnavailable } from "@/components/wiki/feature-map/feature-map-unavailable";
import { MapGenerationPanel } from "@/components/wiki/feature-map/map-generation-panel";
import { FeatureMapNavigator } from "@/components/wiki/feature-map/feature-map-navigator";
import { EvidenceRecapturePanel } from "@/components/wiki/feature-map/evidence-recapture-panel";
import { readPageCharts } from "../[slug]/page-charts";
import type { ServedScope } from "../scope";

/** What became of a retired Feature id, as the notice names it; null for an id the map never held. */
function retiredView(map: FeatureMap, featureId: FeatureId) {
  const found = findRetiredFeature(map, featureId);
  return found
    ? {
        name: found.retired.name,
        successors: found.successors.map((successor) => ({ featureId: successor.featureId, name: successor.name })),
      }
    : null;
}

/** The Feature map's file as a person finds it: relative to the source root where it can be. */
function mapFileLabel(scope: ServedScope): string {
  const { cwd, wikiDir } = scope.target;
  return `${effectiveWikiLabelBase(cwd, wikiDir)}/feature-map.json`;
}

/**
 * The Page this route's address was taken from, when the wiki holds one
 * (`GRANDFATHERED_ROUTE_SLUGS`). Reported here because this is where its old
 * URL now leads.
 */
function shadowedPageNotice(scope: ServedScope, pages: readonly LoadedPage[]) {
  const page = pages.find(({ slug }) => isRouteShadowedSlug(slug));
  if (!page) return null;
  const { cwd, wikiDir } = scope.target;
  const title = page.frontmatter?.title ?? parseFrontmatterScalars(page.source).title ?? page.slug;
  return (
    <ShadowedPageNotice
      page={{
        title,
        fileLabel: `${effectiveWikiLabelBase(cwd, wikiDir)}/${page.slug}${PAGE_FILE_EXTENSION}`,
        url: page.id ? pageUrl({ id: page.id, title, slug: page.slug }) : null,
      }}
    />
  );
}

/**
 * The Feature map route's body, shared by every level of the map: the app,
 * one Feature domain open, and one Feature selected inside it. `featureId`
 * is the Feature the URL names, already read as an id: which Feature that
 * is, if any, is decided here against the map as it is on disk.
 */
export async function FeatureMapScreen({
  scope,
  query,
  featureId,
  load: given,
}: {
  scope: ServedScope;
  query: PageSearchParams;
  featureId: FeatureId | null;
  /** The map the route already read, checked against a Workspace link's checkout; read here when absent. */
  load: FeatureMapLoad & { revision?: string | null };
}) {
  const { wikiDir } = scope.target;
  const load = given;
  const pages = await loadWikiPagesCached(wikiDir);
  const shadowed = shadowedPageNotice(scope, pages);

  if (load.status !== "ok") {
    return (
      <FeatureMapUnavailable
        failure={load}
        fileLabel={mapFileLabel(scope)}
        notice={shadowed}
        // The wiki's Pages decide the path: a wiki with none is initialized
        // by bootstrap, and one with Pages through Discovery.
        generate={
          load.status === "missing" ? (
            <MapGenerationPanel trigger={pages.length === 0 ? "bootstrap" : "discovery"} hasMap={false} />
          ) : undefined
        }
      />
    );
  }

  // The Hand-overs to other members' Features its Workspaces store, read as the map's own.
  const map = await withWorkspaceHandOvers(load.map, { cwd: scope.target.cwd, projectId: scope.projectId });
  const feature = featureId ? findFeature(map, featureId) : null;
  // Every level is opened in place from here on, so every link of the map is
  // resolved now: each State chart is read once, through the compile cache.
  const placement = openEvidencePlacement(scope.target);
  const [links, crossProject, failedBindings, verdicts, offTrunk] = await Promise.all([
    readPageSuccessors(wikiDir).then((successors) =>
      resolveLinks(map.features, indexWikiPages(pages), readPageCharts, successors),
    ),
    // Both ends of a hand-over to another Workspace member, read from that member's map now.
    resolveCrossProjectLinks(map, { cwd: scope.target.cwd, projectId: scope.projectId }),
    readFailedBindings(wikiDir),
    // Every Feature's own evidence, judged against the checkout now; no Agent is asked.
    placement.then((opened) => judgeMap(map, { cwd: scope.target.cwd, placement: opened })),
    // Captures a merge left beside the Trunk's first-parent line, which the map offers to capture again.
    placement.then((opened) => findOffTrunkFeatures(map, opened)).catch(() => []),
  ]);

  // Every level's layout, from the map and where its links lead now: the reader moves between levels without asking again.
  const flows = await layOutFeatureMapFlows(map, linkStatesOf(links));

  return (
    <FeatureMapNavigator
      map={map}
      links={{ ...links, crossProject }}
      flows={flows}
      verdicts={verdicts}
      initial={{ place: readFeatureMapPlace(query), featureId: feature?.featureId ?? null }}
      // A binding that was refused is shown on the Feature it was for.
      failedBindings={failedBindings}
      // The same choice of path as on a wiki with no map: the Pages decide it.
      generate={<MapGenerationPanel trigger={pages.length === 0 ? "bootstrap" : "discovery"} hasMap
        questions={load.revision ? { revision: load.revision, active: map.unknowns } : undefined} />}
      arrivalNotice={
        featureId && !feature ? <FeatureGoneNotice featureId={featureId} retired={retiredView(map, featureId)} /> : null
      }
      notice={
        <>
          {shadowed}
          {offTrunk.length > 0 && <EvidenceRecapturePanel count={offTrunk.length} />}
        </>
      }
    />
  );
}
