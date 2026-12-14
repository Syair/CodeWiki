import {
  routingMapPageById,
  type RoutingMap,
} from "@/lib/wiki/store/routing-map";
import { parseFrontmatterScalars } from "@/lib/wiki/page/frontmatter";
import { readPage, type RawPage } from "@/lib/wiki/store/read";
import { ensureRoutingMap, loadWikiPagesCached } from "@/lib/wiki/store/wiki-index";
import type { LoadedPage } from "@/lib/wiki/store/wiki-pages";
import {
  indexPagesById,
  pageById,
  parseCanonicalPageSegment,
  resolvePageSegment,
} from "@/lib/wiki/page/page-url";

type ResolvedPageRequest = {
  page: Pick<RawPage, "slug" | "source">;
  id: string | null;
  title: string;
  canonicalUrl: string;
  isCanonical: boolean;
};

export type PageRouteDeps = {
  loadMap: (wikiDir: string) => Promise<RoutingMap>;
  readOne: (slug: string, wikiDir: string) => Promise<RawPage | null>;
  loadCorpus: (wikiDir: string) => Promise<LoadedPage[]>;
};

const DEFAULT_PAGE_ROUTE_DEPS: PageRouteDeps = {
  // The related rail must see the same routing identities as the Page.
  loadMap: ensureRoutingMap,
  readOne: readPage,
  // Use the request-scoped corpus seam when the map misses a just-authored
  // id; callers that already loaded a corpus can still inject it directly.
  loadCorpus: loadWikiPagesCached,
};

/** Resolve a reader URL to one on-disk page and its current canonical URL. */
export async function resolvePageRequest(
  segment: string,
  wikiDir: string,
  deps: PageRouteDeps = DEFAULT_PAGE_ROUTE_DEPS,
): Promise<ResolvedPageRequest | null> {
  const parsed = parseCanonicalPageSegment(segment);
  let page: Pick<RawPage, "slug" | "source"> | null = null;
  let indexedTitle: string | null = null;

  if (parsed) {
    // Normal path: the committed map already owns id -> storage-slug routing.
    // Read only the requested MDX file instead of parsing the entire corpus.
    const map = await deps.loadMap(wikiDir);
    const entry = routingMapPageById(map, parsed.id);
    if (entry) {
      indexedTitle = entry.title;
      page = await deps.readOne(entry.slug, wikiDir);
    }

    // A hand-authored page can briefly predate its map rebuild. Preserve the
    // pages-as-source-of-truth fallback, but keep it off the normal hot path.
    if (!page) {
      const loaded = await deps.loadCorpus(wikiDir);
      const fallback = pageById(indexPagesById(loaded), parsed.id);
      if (fallback) page = fallback;
    }
  } else {
    // Legacy storage URL: one direct file read discovers its redirect target.
    page = await deps.readOne(segment, wikiDir);
  }

  if (!page) return null;
  const scalars = parseFrontmatterScalars(page.source);
  const candidate = {
    page,
    id: scalars.id ?? parsed?.id ?? null,
    title: scalars.title ?? indexedTitle ?? page.slug,
    slug: page.slug,
  };
  const match = resolvePageSegment(segment, [candidate]);
  if (!match) return null;
  return {
    page: match.page.page,
    id: match.page.id,
    title: match.page.title,
    canonicalUrl: match.canonicalUrl,
    isCanonical: match.isCanonical,
  };
}
