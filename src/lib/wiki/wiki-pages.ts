/**
 * The one page-corpus reader (COD-47). Every "walk the wiki dir and parse each
 * page" sweep in the codebase goes through this module — the sidebar, search,
 * cross-links, the routing map, drift, catch-up, consolidation, discard. One
 * walk, one skip policy, two views:
 *
 *   - `loadWikiPages` — the read view. Every *readable* page is returned, even
 *     when its frontmatter fails the schema (`frontmatter`/`body` are then null
 *     but `source` is present) — so the lenient sidebar parser still sees it
 *     while strict consumers (cross-links, search, map-build) skip it. Safe to
 *     share across a render (`loadWikiPagesCached` in `wiki-index.ts`).
 *
 *   - `loadPageDocs` — the write view: the raw mutable YAML object (`data`) +
 *     body + on-disk path, for the flows that rewrite frontmatter (id stamping,
 *     consolidation merge/re-parent, discard). Never cached, deliberately not
 *     reachable from the read view — a cached reader must not be able to mutate
 *     a page another consumer is reading.
 *
 * The key-touching mutations live here too (`setParent`, `setIdentity`,
 * `unionReferences`), so callers say what they mean instead of naming YAML keys
 * and re-learning the "mutate `data`, not `frontmatter`" rule at every site.
 *
 * React-free on purpose: the MCP server bundles modules that reach here, so the
 * `cache()`-wrapped variant lives in `wiki-index.ts`, not here.
 */

import { splitPage } from "@/lib/drift/frontmatter";
import { PAGE_TYPES, type PageType, type Role } from "@/lib/wiki/schema";
import type { Frontmatter } from "@/lib/wiki/schema";
import {
  listSlugs,
  parseFrontmatterScalars,
  readPage,
  type PageSummary,
} from "@/lib/wiki/read";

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
 * A page in its writable form. `data` is the raw parsed YAML object — mutate
 * it (via the helpers below) and rewrite with `joinPage`, so keys outside the
 * schema survive the round-trip. Pages whose frontmatter doesn't parse have no
 * doc form: they can't be rewritten safely.
 */
export type PageDoc = {
  /** The immutable page id, or null on a pre-migration page. */
  id: string | null;
  slug: string;
  /** Absolute on-disk path, for atomic in-place rewrites. */
  path: string;
  /** Raw mutable YAML object — the write target. */
  data: Record<string, unknown>;
  /** Body after the fence. */
  body: string;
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

/**
 * The write view: every page with parseable frontmatter, as a mutable
 * {@link PageDoc}. Unparseable pages are excluded — a rewrite would destroy
 * whatever the human meant that file to be.
 */
export async function loadPageDocs(wikiDir: string): Promise<PageDoc[]> {
  const out: PageDoc[] = [];
  for (const slug of await listSlugs(wikiDir)) {
    const raw = await readPage(slug, wikiDir);
    if (!raw) continue;
    const split = splitPage(raw.source);
    if (!split) continue;
    out.push({
      id: split.frontmatter.id ?? null,
      slug,
      path: raw.path,
      data: split.data,
      body: split.body,
    });
  }
  return out;
}

/** Re-parent a page in the navigation forest; `null` makes it a root. */
export function setParent(doc: PageDoc, parentId: string | null): void {
  if (parentId === null) delete doc.data.parent;
  else doc.data.parent = parentId;
}

/** Stamp identity frontmatter (ADR-0013) onto a doc. */
export function setIdentity(
  doc: PageDoc,
  opts: { id?: string; provenance?: string },
): void {
  if (opts.id !== undefined) {
    doc.data.id = opts.id;
    doc.id = opts.id;
  }
  if (opts.provenance !== undefined) doc.data.provenance = opts.provenance;
}

/**
 * Fold `dissolve`'s references into `keep`'s, deduplicating structurally —
 * the merge half of Consolidation (ADR-0015).
 */
export function unionReferences(keep: PageDoc, dissolve: PageDoc): void {
  const a = Array.isArray(keep.data.references) ? keep.data.references : [];
  const b = Array.isArray(dissolve.data.references) ? dissolve.data.references : [];
  const seen = new Set(a.map((r) => JSON.stringify(r)));
  for (const r of b) {
    const k = JSON.stringify(r);
    if (!seen.has(k)) {
      seen.add(k);
      a.push(r);
    }
  }
  keep.data.references = a;
}

/**
 * List every page with its sidebar-relevant frontmatter scalars (`title`,
 * `type`). Pages whose frontmatter can't be parsed or whose `type` isn't a
 * known PageType are skipped, not thrown — the sidebar degrades gracefully if
 * one page is malformed.
 *
 * Pass `pages` to reuse a render's shared page read (COD-47); omit it to read
 * from disk. The parse stays lenient (scalar-level, not the strict `splitPage`)
 * either way, so a page with valid title/type but malformed deeper frontmatter
 * still appears in the nav.
 */
export async function listPagesWithFrontmatter(
  wikiDir: string,
  pages?: { slug: string; source: string }[],
): Promise<PageSummary[]> {
  const sources = pages ?? (await loadWikiPages(wikiDir));
  const out: PageSummary[] = [];
  for (const { slug, source } of sources) {
    const fm = parseFrontmatterScalars(source);
    if (!fm.title) continue;
    if (!PAGE_TYPES.includes(fm.type as PageType)) continue;
    out.push({
      slug,
      title: fm.title,
      type: fm.type as PageType,
      role: (fm.role as Role) ?? null,
      generatedAt: fm.generated_at ?? null,
      id: fm.id ?? null,
      parent: fm.parent ?? null,
    });
  }
  return out;
}
