import { cache } from "react";
import { notFound, redirect } from "next/navigation";
import { loadFeatureMap, parseFeatureMap, type FeatureMapLoad } from "@/lib/wiki/feature-map/load";
import { findFeature } from "@/lib/wiki/feature-map/outline";
import { withSearchParams, type PageSearchParams } from "@/lib/wiki/page/page-url";
import {
  featureMapWikiUrl,
  featureWikiUrl,
  parseFeatureSegment,
  scopedWikiUrl,
} from "@/lib/wiki/placement/reader-url";
import { readerScope, pinnedReaderPage, servedScope, type ReaderParams } from "../../scope";
import { FeatureMapScreen } from "../screen";
import { ASK_CHECKOUT_PARAM, checkoutToken } from "@/lib/wiki/workspace/checkout-token";
import { checkedSearchResult } from "../../search-result";
import { assertImpactDirectory, readExact, readImpactDirectory } from "@/lib/wiki/workspace-impact/snapshot";
import { featureMapPath } from "@/lib/wiki/store/layout";
import { AskCitationRefused, CHECKOUT_MOVED_REASON } from "@/components/wiki/ask-citation-refused";

export const dynamic = "force-dynamic";

type Params = ReaderParams<{ feature: string }>;

/**
 * The Feature map this request shows. Without a `checkout` value it is read
 * as it always was. With one (a Workspace link checked against one checkout,
 * COD-305/COD-309), the file is read through the pinned wiki directory whose
 * token was checked, and both registered directories are checked again after
 * the read, as the Page reader does (COD-322): a wiki replaced at any point
 * gives "checkout-changed", never its map. One read per request, shared by
 * the title and the screen.
 */
const loadCheckedFeatureMap = cache(async (
  wikiDir: string, cwd: string, projectId: string | null, checkout: PageSearchParams[string],
): Promise<FeatureMapLoad | "checkout-changed"> => {
  if (checkout === undefined) return loadFeatureMap(wikiDir);
  if (typeof checkout !== "string" || !projectId) return "checkout-changed";
  const signal = new AbortController().signal;
  const [source, wiki] = await Promise.all([readImpactDirectory(cwd, signal), readImpactDirectory(wikiDir, signal)]);
  if (!source || !wiki || checkoutToken(projectId, source, wiki) !== checkout) return "checkout-changed";
  const wikiPin = { ...wiki, registeredPath: wikiDir };
  const path = featureMapPath(wikiDir);
  const [read] = await Promise.allSettled([readExact(wiki.path, featureMapPath(""), Infinity, signal, wikiPin)]);
  try {
    await Promise.all([
      assertImpactDirectory({ ...source, registeredPath: cwd }, signal),
      assertImpactDirectory(wikiPin, signal),
    ]);
  } catch {
    return "checkout-changed";
  }
  if (read.status === "rejected") return "checkout-changed";
  const file = read.value;
  if (file.kind === "missing") return { path, status: "missing" };
  if (file.kind !== "ok") return "checkout-changed";
  return { path, ...parseFeatureMap(file.text) };
});

/**
 * A Feature: the last level of the Feature map. The id in the segment is the
 * Feature; the slug before it only describes it, so a slug that no longer
 * matches the Feature's name is corrected by a redirect and never decides
 * which Feature is shown.
 */
async function FeaturePage({
  params,
  searchParams,
}: {
  params: Params;
  searchParams: Promise<PageSearchParams>;
}) {
  const { feature: segment } = await params;
  const query = await searchParams;
  const here = `${featureMapWikiUrl()}/${encodeURIComponent(segment)}`;
  const scope = await servedScope(params, { wikiUrl: here, searchParams: query });
  if (!scope) return null;
  const featureId = parseFeatureSegment(segment);
  if (!featureId) notFound();

  // A Workspace link checked against one checkout (COD-305, COD-309) is
  // refused when its Project id now opens another one, or its wiki moved.
  const load = await loadCheckedFeatureMap(scope.target.wikiDir, scope.target.cwd, scope.projectId, query[ASK_CHECKOUT_PARAM]);
  if (load === "checkout-changed") {
    return <AskCitationRefused title="This linked Feature is not opened" reason={CHECKOUT_MOVED_REASON} />;
  }
  const feature = load.status === "ok" ? findFeature(load.map, featureId) : null;
  if (feature && featureWikiUrl(feature) !== here) {
    redirect(scopedWikiUrl(scope.projectId, withSearchParams(featureWikiUrl(feature), query)));
  }

  return <FeatureMapScreen scope={scope} query={query} featureId={featureId} load={load} />;
}

export async function generateMetadata({ params, searchParams }: { params: Params; searchParams: Promise<PageSearchParams> }) {
  if ((await searchParams)?.searchWorkspace !== undefined) return { title: "Workspace search result" };
  const { feature: segment, projectId } = await params;
  const scope = await readerScope(projectId);
  const featureId = parseFeatureSegment(segment);
  if (scope.kind !== "served" || !featureId) return { title: "Feature map" };
  const load = await loadCheckedFeatureMap(
    scope.target.wikiDir, scope.target.cwd, scope.projectId, (await searchParams)[ASK_CHECKOUT_PARAM],
  );
  if (load === "checkout-changed") return { title: "Not opened" };
  const feature = load.status === "ok" ? findFeature(load.map, featureId) : null;
  return { title: feature ? `${feature.name} · Feature map` : "Feature map" };
}

export default pinnedReaderPage(checkedSearchResult(FeaturePage));
