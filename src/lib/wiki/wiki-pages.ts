/**
 * One read of the wiki's pages, shared across a render (COD-47).
 *
 * The reader render used to walk the pages directory several times — the sidebar
 * (`listPagesWithFrontmatter`), the cross-link scan (`crossLinkEdges`), and the
 * search corpus each did their own `listSlugs → readPage → splitPage` sweep.
 * `loadWikiPages` does that walk once and hands back the parsed pages, which
 * those consumers accept as an injected list.
 *
 * Every *readable* page is returned, even when its frontmatter fails the schema
 * (`frontmatter`/`body` are then null but `source` is present) — so the lenient
 * sidebar parser still sees it while the strict consumers (`crossLinkEdges`,
 * search, map-build) skip it, exactly as they did when reading on their own.
 *
 * React-free on purpose: the MCP server bundles modules that reach here, so the
 * `cache()`-wrapped variant lives in `wiki-index.ts`, not here.
 */

import { splitPage } from "@/lib/drift/frontmatter";
import type { Frontmatter } from "@/lib/wiki/schema";
import { listSlugs, readPage } from "@/lib/wiki/read";

/** One page read + best-effort parsed off disk. */
export type LoadedPage = {
  slug: string;
  /** Full MDX source (frontmatter fence + body). Always present. */
  source: string;
  /** Parsed+validated frontmatter, or null when the fence didn't parse. */
  frontmatter: Frontmatter | null;
  /** Body after the fence, or null when the fence didn't parse. */
  body: string | null;
  /** Convenience: the immutable page id, or null when absent/unparsed. */
  id: string | null;
};

/**
 * Read + parse every page in `wikiDir` once. Unreadable pages are skipped;
 * pages whose frontmatter doesn't parse are kept with null `frontmatter`/`body`
 * so lenient consumers still see them. Plain core — call `loadWikiPagesCached`
 * (`wiki-index.ts`) from app/RSC code to share the read across one render.
 */
export async function loadWikiPages(wikiDir: string): Promise<LoadedPage[]> {
  const out: LoadedPage[] = [];
  for (const slug of await listSlugs(wikiDir)) {
    const raw = await readPage(slug, wikiDir);
    if (!raw) continue;
    const split = splitPage(raw.source);
    out.push({
      slug,
      source: raw.source,
      frontmatter: split?.frontmatter ?? null,
      body: split?.body ?? null,
      id: split?.frontmatter.id ?? null,
    });
  }
  return out;
}
