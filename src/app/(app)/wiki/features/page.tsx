import type { PageSearchParams } from "@/lib/wiki/page/page-url";
import { featureMapWikiUrl } from "@/lib/wiki/placement/reader-url";
import { pinnedReaderPage, servedScope, type ReaderParams } from "../scope";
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
  return <FeatureMapScreen scope={scope} query={query} featureId={null} />;
}

export default pinnedReaderPage(FeatureMapPage);
