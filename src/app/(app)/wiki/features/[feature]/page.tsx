import { notFound, redirect } from "next/navigation";
import { loadFeatureMap } from "@/lib/wiki/feature-map/load";
import { findFeature } from "@/lib/wiki/feature-map/outline";
import { withSearchParams, type PageSearchParams } from "@/lib/wiki/page/page-url";
import {
  featureMapWikiUrl,
  featureWikiUrl,
  parseFeatureSegment,
  scopedWikiUrl,
} from "@/lib/wiki/placement/reader-url";
import { readerScope, servedScope, type ReaderParams } from "../../scope";
import { FeatureMapScreen } from "../screen";
import { refusesCheckedCheckout } from "@/lib/wiki/workspace/checkout-token";
import { AskCitationRefused, CHECKOUT_MOVED_REASON } from "@/components/wiki/ask-citation-refused";

export const dynamic = "force-dynamic";

type Params = ReaderParams<{ feature: string }>;

/**
 * A Feature: the last level of the Feature map. The id in the segment is the
 * Feature; the slug before it only describes it, so a slug that no longer
 * matches the Feature's name is corrected by a redirect and never decides
 * which Feature is shown.
 */
export default async function FeaturePage({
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
  // A Workspace link checked against one checkout (COD-305, COD-309) is refused
  // before anything is read when its Project id now opens another one.
  if (await refusesCheckedCheckout(query, scope.projectId, scope.target)) {
    return <AskCitationRefused title="This linked Feature is not opened" reason={CHECKOUT_MOVED_REASON} />;
  }

  const featureId = parseFeatureSegment(segment);
  if (!featureId) notFound();

  const load = await loadFeatureMap(scope.target.wikiDir);
  const feature = load.status === "ok" ? findFeature(load.map, featureId) : null;
  if (feature && featureWikiUrl(feature) !== here) {
    redirect(scopedWikiUrl(scope.projectId, withSearchParams(featureWikiUrl(feature), query)));
  }

  return <FeatureMapScreen scope={scope} query={query} featureId={featureId} />;
}

export async function generateMetadata({ params, searchParams }: { params: Params; searchParams: Promise<PageSearchParams> }) {
  const { feature: segment, projectId } = await params;
  const scope = await readerScope(projectId);
  const featureId = parseFeatureSegment(segment);
  if (scope.kind !== "served" || !featureId) return { title: "Feature map" };
  if (await refusesCheckedCheckout(await searchParams, scope.projectId, scope.target)) return { title: "Not opened" };
  const load = await loadFeatureMap(scope.target.wikiDir);
  const feature = load.status === "ok" ? findFeature(load.map, featureId) : null;
  return { title: feature ? `${feature.name} · Feature map` : "Feature map" };
}
