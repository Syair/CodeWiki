import { loadFeatureMap } from "@/lib/wiki/feature-map/load";
import type { FeatureId } from "@/lib/wiki/feature-map/id";
import { findFeature } from "@/lib/wiki/feature-map/outline";
import { readFailedBindings } from "@/lib/wiki/map-integrator/binding-store";
import { parseFrontmatterScalars } from "@/lib/wiki/page/frontmatter";
import { pageUrl, type PageSearchParams } from "@/lib/wiki/page/page-url";
import { readFeatureMapPlace } from "@/lib/wiki/placement/reader-url";
import { indexWikiPages, nameSharedThings, viewFeature } from "@/lib/wiki/reader/feature-view";
import { PAGE_FILE_EXTENSION } from "@/lib/wiki/store/layout";
import { effectiveWikiLabelBase } from "@/lib/wiki/store/page-location-server";
import { isRouteShadowedSlug } from "@/lib/wiki/store/read";
import { loadWikiPagesCached } from "@/lib/wiki/store/wiki-index";
import type { LoadedPage } from "@/lib/wiki/store/wiki-pages";
import { FeatureGoneNotice, ShadowedPageNotice } from "@/components/wiki/feature-map/feature-map-notices";
import { FeatureMapUnavailable } from "@/components/wiki/feature-map/feature-map-unavailable";
import { MapGenerationPanel } from "@/components/wiki/feature-map/map-generation-panel";
import { FeatureMapView } from "@/components/wiki/feature-map/feature-map-view";
import { readPageCharts } from "../[slug]/page-charts";
import type { ServedScope } from "../scope";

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
}: {
  scope: ServedScope;
  query: PageSearchParams;
  featureId: FeatureId | null;
}) {
  const { wikiDir } = scope.target;
  const [load, pages] = await Promise.all([loadFeatureMap(wikiDir), loadWikiPagesCached(wikiDir)]);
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

  const { map } = load;
  const place = readFeatureMapPlace(query);
  const index = indexWikiPages(pages);
  const feature = featureId ? findFeature(map, featureId) : null;
  const selected = feature ? await viewFeature(map, feature, index, readPageCharts) : null;
  // Only an open Feature domain names what its Features share, so only then are its charts read.
  const names =
    selected || (place.domain !== null && !place.list)
      ? await nameSharedThings(map, index, readPageCharts)
      : undefined;

  // A binding that was refused is shown on the Feature it was for.
  const failedBindings = selected
    ? (await readFailedBindings(wikiDir)).filter((entry) => entry.featureId === selected.feature.featureId)
    : [];

  return (
    <FeatureMapView
      map={map}
      place={place}
      selected={selected}
      names={names}
      failedBindings={failedBindings}
      // The same choice of path as on a wiki with no map: the Pages decide it.
      generate={<MapGenerationPanel trigger={pages.length === 0 ? "bootstrap" : "discovery"} hasMap />}
      notice={
        <>
          {featureId && !feature && <FeatureGoneNotice featureId={featureId} />}
          {shadowed}
        </>
      }
    />
  );
}
