/**
 * Search index for the command palette. ADR-0005 makes the reader a docs
 * site; this is its search box. The wiki is small (tens of pages), so the
 * index is the whole corpus shipped to the client — page titles, H2 headings,
 * and cited code references — and matching happens in the palette.
 *
 * Before reading page bytes, a cheap metadata fingerprint detects whether the
 * corpus changed. Unchanged requests reuse the previous index; create/update/
 * move/remove operations change the key and rebuild. The process cache is
 * bounded by target count and deduplicates in-flight work.
 */

import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { mapBounded } from "@/lib/util/async";
import { VersionedCache } from "@/lib/util/memo";
import { extractH2Headings, listSlugs } from "./read";
import { loadWikiPages, type LoadedPage } from "./wiki-pages";
import type { SearchEntry } from "./search-payload";
import { pagePath } from "./layout";

export type { SearchEntry } from "./search-payload";

/** Bump when the fields or ordering emitted by this module change. */
const SEARCH_INDEX_VERSION = 1;

/** A long-lived server may serve several projects; retain only a small LRU. */
const SEARCH_INDEX_CACHE_MAX_TARGETS = 32;
const FINGERPRINT_CONCURRENCY = 32;

const searchIndexCache = new VersionedCache<SearchEntry[]>(SEARCH_INDEX_CACHE_MAX_TARGETS);

/**
 * Build an inexpensive identity before loading page bytes. A changed filename
 * (create/remove/move), byte length, or nanosecond mtime invalidates the index;
 * an unchanged directory can return the cached entries without parsing every
 * page again. `ctimeNs` closes the common same-size rewrite case on filesystems
 * where mtime precision is coarser than a request interval.
 */
function corpusKey(wikiDir: string, pages: readonly LoadedPage[]): string {
  const hash = createHash("sha1");
  hash.update(String(SEARCH_INDEX_VERSION)).update("\0").update(wikiDir);
  for (const page of pages) {
    hash.update("\0").update(page.slug).update("\0").update(page.source);
  }
  return hash.digest("hex");
}

/**
 * Fingerprint the page corpus using only directory names and file metadata.
 * Routing-map freshness shares this primitive so both derived indexes agree on
 * when an on-disk page was added, removed, or rewritten without parsing it.
 */
export async function pageCorpusFingerprint(wikiDir: string): Promise<string> {
  const slugs = await listSlugs(wikiDir);
  const stamps = await mapBounded(slugs, FINGERPRINT_CONCURRENCY, async (slug) => {
    try {
      const info = await stat(pagePath(wikiDir, slug), { bigint: true });
      return `${slug}\0${info.size}\0${info.mtimeNs}\0${info.ctimeNs}`;
    } catch {
      // A file can disappear between readdir and stat. Keep the name in the
      // identity; the next request's directory walk will remove it and move
      // the key again, so no stale entry can be served indefinitely.
      return `${slug}\0gone`;
    }
  });
  const hash = createHash("sha1");
  hash.update(String(SEARCH_INDEX_VERSION)).update("\0").update(wikiDir);
  for (const stamp of stamps) hash.update("\0").update(stamp);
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
    const { title, type, references } = page.frontmatter;

    entries.push({ kind: "page", id: page.id, slug, title, type });

    for (const heading of extractH2Headings(page.source)) {
      entries.push({ kind: "heading", id: page.id, slug, pageTitle: title, heading });
    }

    for (const ref of references) {
      const label =
        ref.kind === "symbol"
          ? `${ref.path} # ${ref.symbol}`
          : ref.kind === "lines"
            ? `${ref.path}:${ref.lines[0]}-${ref.lines[1]}`
            : ref.path;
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
  const target = resolve(wikiDir);
  const key = pages
    ? corpusKey(target, pages)
    : await pageCorpusFingerprint(target);
  // The loaded pages are the snapshot this caller can prove it read, so a
  // build is shared only with callers that observed the same key.
  const loadPages = options?.loadPages ?? loadWikiPages;
  return searchIndexCache.load(target, key, () =>
    (pages ? Promise.resolve(pages) : loadPages(target)).then(extractEntries),
  );
}
