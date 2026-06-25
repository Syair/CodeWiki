/**
 * Search index for the command palette. ADR-0005 makes the reader a docs
 * site; this is its search box. The wiki is small (tens of pages), so the
 * index is the whole corpus shipped to the client — page titles, H2 headings,
 * and cited code references — and matching happens in the palette. Built
 * fresh per request; nothing is stored.
 */

import { splitPage } from "@/lib/drift/frontmatter";
import { extractH2Headings, listSlugs, readPage } from "./read";
import type { PageType } from "./schema";

export type SearchEntry =
  | { kind: "page"; slug: string; title: string; type: PageType }
  | { kind: "heading"; slug: string; pageTitle: string; heading: string }
  | {
      kind: "reference";
      slug: string;
      pageTitle: string;
      /** Display label, e.g. "src/auth.ts # login" or "config.ts:3-9". */
      label: string;
    };

export async function buildSearchIndex(wikiDir: string): Promise<SearchEntry[]> {
  const entries: SearchEntry[] = [];
  for (const slug of await listSlugs(wikiDir)) {
    try {
      const raw = await readPage(slug, wikiDir);
      const page = raw ? splitPage(raw.source) : null;
      if (!page) continue;
      const { title, type, references } = page.frontmatter;

      entries.push({ kind: "page", slug, title, type });

      for (const heading of extractH2Headings(raw!.source)) {
        entries.push({ kind: "heading", slug, pageTitle: title, heading });
      }

      for (const ref of references) {
        const label =
          ref.kind === "symbol"
            ? `${ref.path} # ${ref.symbol}`
            : ref.kind === "lines"
              ? `${ref.path}:${ref.lines[0]}-${ref.lines[1]}`
              : ref.path;
        entries.push({ kind: "reference", slug, pageTitle: title, label });
      }
    } catch {
      // unreadable page — skip, same degradation as the sidebar
    }
  }
  return entries;
}
