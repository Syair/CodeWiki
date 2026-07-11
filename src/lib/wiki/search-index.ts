/**
 * Search index for the command palette. ADR-0005 makes the reader a docs
 * site; this is its search box. The wiki is small (tens of pages), so the
 * index is the whole corpus shipped to the client — page titles, H2 headings,
 * and cited code references — and matching happens in the palette. Built
 * fresh per request; nothing is stored.
 */

import { extractH2Headings } from "./read";
import { loadWikiPages, type LoadedPage } from "./wiki-pages";
import type { PageType } from "./schema";

export type SearchEntry =
  | { kind: "page"; id: string | null; slug: string; title: string; type: PageType }
  | { kind: "heading"; id: string | null; slug: string; pageTitle: string; heading: string }
  | {
      kind: "reference";
      id: string | null;
      slug: string;
      pageTitle: string;
      /** Display label, e.g. "src/auth.ts # login" or "config.ts:3-9". */
      label: string;
    };

export async function buildSearchIndex(
  wikiDir: string,
  pages?: LoadedPage[],
): Promise<SearchEntry[]> {
  const loaded = pages ?? (await loadWikiPages(wikiDir));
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
