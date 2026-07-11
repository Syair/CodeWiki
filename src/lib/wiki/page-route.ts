import { loadOrBuildRoutingMap, type RoutingMap } from "./routing-map";
import {
  parseFrontmatterScalars,
  readPage,
  type RawPage,
} from "./read";
import { loadWikiPages, type LoadedPage } from "./wiki-pages";
import {
  parseCanonicalPageSegment,
  resolvePageSegment,
} from "./page-url";

export type ResolvedPageRequest = {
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

const DEFAULT_DEPS: PageRouteDeps = {
  loadMap: loadOrBuildRoutingMap,
  readOne: readPage,
  loadCorpus: loadWikiPages,
};

/** Resolve a reader URL to one on-disk page and its current canonical URL. */
export async function resolvePageRequest(
  segment: string,
  wikiDir: string,
  deps: PageRouteDeps = DEFAULT_DEPS,
): Promise<ResolvedPageRequest | null> {
  const parsed = parseCanonicalPageSegment(segment);
  let page: Pick<RawPage, "slug" | "source"> | null = null;
  let indexedTitle: string | null = null;

  if (parsed) {
    // Normal path: the committed map already owns id -> storage-slug routing.
    // Read only the requested MDX file instead of parsing the entire corpus.
    const map = await deps.loadMap(wikiDir);
    const entry = map.pages.find((candidate) => candidate.id === parsed.id);
    if (entry) {
      indexedTitle = entry.title;
      page = await deps.readOne(entry.slug, wikiDir);
    }

    // A hand-authored page can briefly predate its map rebuild. Preserve the
    // pages-as-source-of-truth fallback, but keep it off the normal hot path.
    if (!page) {
      const loaded = await deps.loadCorpus(wikiDir);
      const fallback = loaded.find((candidate) => candidate.id === parsed.id);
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
