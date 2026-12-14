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
  if (load.status !== "ok") {
    const pages = await loadWikiPagesCached(wikiDir);
    return (
      <FeatureMapUnavailable
        failure={load}
        fileLabel={mapFileLabel(scope)}
        notice={shadowedPageNotice(scope, pages)}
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

  // Start the Git reads alongside the corpus. Each branch takes the same
  // map (including Workspace Hand-overs) and the same Evidence placement.
  const project = { cwd: scope.target.cwd, projectId: scope.projectId };
  const pageRead = loadWikiPagesCached(wikiDir);
  const mapRead = withWorkspaceHandOvers(load.map, project);
  const placement = openEvidencePlacement(scope.target);
  const evidence = Promise.all([mapRead, placement]);
  const linkRead = Promise.all([mapRead, pageRead, readPageSuccessors(wikiDir)]).then(
    ([map, pages, successors]) => resolveLinks(map.features, indexWikiPages(pages), readPageCharts, successors),
  );
  // Geometry depends on current link states, but can finish while the
  // checkout is still being compared with the captured evidence.
  const [pages, map, links, flows, crossProject, failedBindings, verdicts, offTrunk] = await Promise.all([
    pageRead,
    mapRead,
    linkRead,
    Promise.all([mapRead, linkRead]).then(([map, links]) => layOutFeatureMapFlows(map, linkStatesOf(links))),
    mapRead.then((map) => resolveCrossProjectLinks(map, project)),
    readFailedBindings(wikiDir),
    evidence.then(([map, opened]) => judgeMap(map, { cwd: scope.target.cwd, placement: opened })),
    evidence.then(([map, opened]) => findOffTrunkFeatures(map, opened)).catch(() => []),
  ]);
  const feature = featureId ? findFeature(map, featureId) : null;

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
          {shadowedPageNotice(scope, pages)}
          {offTrunk.length > 0 && <EvidenceRecapturePanel count={offTrunk.length} />}
        </>
      }
    />
  );
}
