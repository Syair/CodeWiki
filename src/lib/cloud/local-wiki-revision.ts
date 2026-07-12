import { buildCompleteSnapshotPublication, loadPermittedAssets } from "./complete-snapshot";
import { compilePage } from "@/lib/wiki/render";
import { loadOrBuildRoutingMap } from "@/lib/wiki/routing-map";
import { loadWikiPages } from "@/lib/wiki/wiki-pages";

/** Computes the path-independent wiki digest used to detect a bad rebind. */
export async function localWikiRevision(wikiDir: string): Promise<{
  wikiRevision: string;
  pageCount: number;
  assetCount: number;
}> {
  const [pages, routingMap] = await Promise.all([
    loadWikiPages(wikiDir),
    loadOrBuildRoutingMap(wikiDir),
  ]);
  await Promise.all(pages.map((page) => compilePage(page.source)));
  const assets = await loadPermittedAssets(wikiDir, pages);
  const publication = buildCompleteSnapshotPublication({
    pages,
    routingMap,
    assets,
    sourceRef: "reconnect-verification",
    sourceCommitSha: "0000000",
  });
  return {
    wikiRevision: publication.wikiRevision,
    pageCount: publication.pages.length,
    assetCount: publication.assets.length,
  };
}
