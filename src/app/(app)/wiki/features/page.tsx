import type { PageSearchParams } from "@/lib/wiki/page/page-url";
import { featureMapWikiUrl } from "@/lib/wiki/placement/reader-url";
import { pinnedReaderPage, servedScope, type ReaderParams } from "../scope";
import { ASK_CHECKOUT_PARAM } from "@/lib/wiki/workspace/checkout-token";
import { AskCitationRefused, CHECKOUT_MOVED_REASON } from "@/components/wiki/ask-citation-refused";
import { loadCheckedFeatureMap } from "./checked-map";
import { FeatureMapScreen } from "./screen";

// The map and the Pages it links are read from disk on every request: a
// link to a Page that was just deleted must not be drawn from a cache.
export const dynamic = "force-dynamic";

export const metadata = { title: "Feature map" };

async function FeatureMapPage({
  params,
  searchParams,
}: {
  params: ReaderParams;
  searchParams: Promise<PageSearchParams>;
}) {
  const query = await searchParams;
  const scope = await servedScope(params, { wikiUrl: featureMapWikiUrl(), searchParams: query });
  if (!scope) return null;
  const checkout = query[ASK_CHECKOUT_PARAM];
  const load = checkout === undefined ? undefined
    : await loadCheckedFeatureMap(scope.target.wikiDir, scope.target.cwd, scope.projectId, checkout);
  if (load === "checkout-changed") {
    return <AskCitationRefused title="This linked Feature map is not opened" reason={CHECKOUT_MOVED_REASON} />;
  }
  return <FeatureMapScreen scope={scope} query={query} featureId={null} load={load} />;
}

export default pinnedReaderPage(FeatureMapPage);
