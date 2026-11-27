/**
 * Search index for the command palette. The reader is a docs site; this is
 * its search box. The wiki is small (tens of pages), so the
 * index is the whole corpus shipped to the client — page titles, H2 headings,
 * and cited code references — and matching happens in the palette.
 *
 * Before reading page bytes, a cheap metadata fingerprint detects whether the
 * corpus changed. Unchanged requests reuse the previous index; create/update/
 * move/remove operations change the key and rebuild. The process cache is
 * bounded by target count and deduplicates in-flight work.
 */

import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { extractH2Headings } from "@/lib/wiki/store/read";
import { createCorpusCache, loadWikiPages, type LoadedPage } from "@/lib/wiki/store/wiki-pages";
import type { SearchEntry } from "./search-payload";
import { referenceDisplayLabel } from "@/lib/wiki/page/schema";

/** Bump when the fields or ordering emitted by this module change. */
const SEARCH_INDEX_VERSION = 1;

/** A long-lived server may serve several projects; retain only a small LRU. */
const SEARCH_INDEX_CACHE_MAX_TARGETS = 32;

const searchIndexCache = createCorpusCache<SearchEntry[]>(SEARCH_INDEX_CACHE_MAX_TARGETS);

/** The identity of a corpus a caller already loaded: its bytes. */
function corpusKey(wikiDir: string, pages: readonly LoadedPage[]): string {
  const hash = createHash("sha1");
  hash.update(String(SEARCH_INDEX_VERSION)).update("\0").update(wikiDir);
  for (const page of pages) {
    hash.update("\0").update(page.slug).update("\0").update(page.source);
  }
  return hash.digest("hex");
}

/** Test/diagnostic hook. */
export function _clearSearchIndexCache(): void {
  searchIndexCache.clear();
}

function extractEntries(loaded: readonly LoadedPage[]): SearchEntry[] {
  const entries: SearchEntry[] = [];
  for (const page of loaded) {
    if (!page.frontmatter) continue; // unparseable — skip, same as the sidebar
    const { slug } = page;
    const { title, type, references, purpose } = page.frontmatter;

    entries.push({ kind: "page", id: page.id, slug, title, type, ...(purpose ? { purpose } : {}) });

    for (const heading of extractH2Headings(page.source)) {
      entries.push({ kind: "heading", id: page.id, slug, pageTitle: title, heading });
    }

    for (const ref of references) {
      const label = referenceDisplayLabel(ref);
      entries.push({ kind: "reference", id: page.id, slug, pageTitle: title, label });
    }
  }
  return entries;
}

export async function buildSearchIndex(
  wikiDir: string,
  pages?: LoadedPage[],
  options?: { loadPages?: typeof loadWikiPages },
): Promise<SearchEntry[]> {
  // Callers that already have a render-scoped corpus (COD-47) key directly by
  // its bytes. The route has no such corpus, so use metadata first: unchanged
  // requests skip `loadWikiPages` and the complete extraction pass entirely.
  // The loaded pages are the snapshot this caller can prove it read, so a
  // build is shared only with callers that observed the same key.
  const loadPages = options?.loadPages ?? loadWikiPages;
  return searchIndexCache.load(
    wikiDir,
    (target) => (pages ? Promise.resolve(pages) : loadPages(target)).then(extractEntries),
    pages ? { version: corpusKey(resolve(wikiDir), pages) } : undefined,
  );
}
