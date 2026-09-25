/**
 * The one page-corpus reader (COD-47). Every "walk the wiki dir and parse each
 * page" sweep in the codebase goes through this module — the sidebar, search,
 * cross-links, the routing map, drift, consolidation. One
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

import { createHash } from "node:crypto";
import { splitPage } from "@/lib/drift/frontmatter";
import {
  PAGE_TYPES,
  ReferenceSchema,
  referenceUnitKey,
  type PageType,
  type Role,
} from "@/lib/wiki/schema";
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
  /**
   * The exact bytes {@link loadPageDocs} read for this Page, or null for a
   * Page built in memory that is not on disk yet. Editing `data` or `body`
   * never changes it: it is the on-disk prior a stamping write is judged
   * against (ADR-0059, Monotone capture), and the bytes `publish` checks the
   * Page still holds before it writes. A transaction that edits one Page
   * twice folds both edits into one write under the stronger intent, so a
   * Page is always judged against the bytes it held when the transaction
   * read it.
   */
  source: string | null;
};

/** Read fan-out: enough to keep the disk busy, bounded so a big wiki can't EMFILE. */
const READ_CONCURRENCY = 32;

async function mapConcurrent<T, R>(
  items: readonly T[],
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  const width = Math.min(READ_CONCURRENCY, items.length);
  await Promise.all(Array.from({ length: width }, worker));
  return out;
}

/**
 * Process-level, content-keyed memo for the read view's frontmatter parse
 * (COD-perf), in the same discipline as `compile-cache.ts`.
 *
 * `splitPage` is `yaml.parse` + a zod validation per page, and it dominated the
 * corpus sweep that every reader navigation, search-index fetch and drift or
 * graph page load performs. Keying by a hash of the *source* — never by time —
 * is what makes this safe where `wiki-index.ts` keeps its loader request-scoped:
 * the page is still read from disk on every call, so an agent that just rewrote
 * a body hashes to a new key and re-parses. Nothing stale can be served; only an
 * unchanged byte-for-byte page skips the parse.
 *
 * The parsed raw YAML is kept alongside the validated read projection so the
 * write view can reuse the expensive `splitPage` work too.  `loadPageDocs`
 * never returns this object directly: every doc receives a deep clone, so two
 * callers can freely mutate their write snapshots without aliasing one
 * another (or the process-level memo).
 */
const PARSE_CACHE_MAX = 2048;
const parseCache = new Map<
  string,
  { frontmatter: Frontmatter; data: Record<string, unknown>; body: string } | null
>();

function parseRead(
  source: string,
): { frontmatter: Frontmatter; data: Record<string, unknown>; body: string } | null {
  const key = createHash("sha1").update(source).digest("hex");
  if (parseCache.has(key)) {
    // Refresh recency: re-insert so the hottest pages survive eviction.
    const hit = parseCache.get(key)!;
    parseCache.delete(key);
    parseCache.set(key, hit);
    return hit;
  }

  const split = splitPage(source);
  // A page that doesn't parse is memoized as such — the failure is a pure
  // function of the same bytes, and re-running yaml on it every sweep is waste.
  const parsed = split
    ? { frontmatter: split.frontmatter, data: split.data, body: split.body }
    : null;
  parseCache.set(key, parsed);
  if (parseCache.size > PARSE_CACHE_MAX) {
    const oldest = parseCache.keys().next().value;
    if (oldest !== undefined) parseCache.delete(oldest);
  }
  return parsed;
}

/**
 * Return the write projection of a cached parse.  `structuredClone` is
 * intentional here rather than cloning the validated `frontmatter`: the raw
 * object preserves unknown YAML keys that structural writers must round-trip.
 */
function parseWrite(
  source: string,
): { frontmatter: Frontmatter; data: Record<string, unknown>; body: string } | null {
  const parsed = parseRead(source);
  if (!parsed) return null;
  return {
    frontmatter: parsed.frontmatter,
    data: structuredClone(parsed.data),
    body: parsed.body,
  };
}

/** Test/diagnostic hook. */
export function _clearPageParseCache(): void {
  parseCache.clear();
}

/**
 * Read + parse every page in `wikiDir` once. Unreadable pages are skipped;
 * pages whose frontmatter doesn't parse are kept with null `frontmatter`/`body`
 * so lenient consumers still see them. Plain core — call `loadWikiPagesCached`
 * (`wiki-index.ts`) from app/RSC code to share the read across one render.
 *
 * Reads fan out (the sweep is pure IO wait, and serializing it forfeited all
 * overlap); the returned order still follows `listSlugs`.
 */
export async function loadWikiPages(wikiDir: string): Promise<LoadedPage[]> {
  const slugs = await listSlugs(wikiDir);
  const raws = await mapConcurrent(slugs, (slug) => readPage(slug, wikiDir));
  const out: LoadedPage[] = [];
  for (const raw of raws) {
    if (!raw) continue;
    const split = parseRead(raw.source);
    out.push({
      slug: raw.slug,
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
  const read = async (slug: string): Promise<PageDoc | null> => {
    const raw = await readPage(slug, wikiDir);
    if (!raw) return null;
    const split = parseWrite(raw.source);
    if (!split) return null;
    return {
      id: split.frontmatter.id ?? null,
      slug,
      path: raw.path,
      data: split.data,
      body: split.body,
      source: raw.source,
    };
  };
  const docs = await mapConcurrent(await listSlugs(wikiDir), read);
  return docs.filter((doc): doc is PageDoc => doc !== null);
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
 * Identity key for a *raw* frontmatter reference. Whatever parses as a
 * Reference keys on its citation unit; anything else falls back to structural
 * equality, which is all that can safely be said about a shape we cannot read.
 * The prefixes keep the two namespaces from colliding.
 */
function referenceIdentity(ref: unknown): string {
  const parsed = ReferenceSchema.safeParse(ref);
  return parsed.success
    ? `unit:${referenceUnitKey(parsed.data)}`
    : `raw:${JSON.stringify(ref)}`;
}

/**
 * Fold `dissolve`'s references into `keep`'s, deduplicating by citation unit —
 * the merge half of Consolidation (ADR-0015).
 *
 * Deduplication keys on {@link referenceUnitKey}, never on the whole object.
 * `body_hash`/`signature_hash` are drift evidence that moves with every
 * commit, so structural equality kept one citation twice whenever the two
 * Pages were generated at different SHAs — which is the *normal* case for a
 * merge, since candidates are selected precisely for overlapping references.
 * The stale twin then reported drift forever on a symbol that was current.
 *
 * First occurrence wins across `keep` then `dissolve`, so the survivor's own
 * evidence is the evidence it keeps: those hashes were captured against the
 * survivor's `generated_at_sha`, which is the snapshot its Drift status is
 * answerable for. Running the pass over `keep`'s own list as well as
 * `dissolve`'s also repairs a survivor already carrying duplicates from an
 * earlier merge.
 */
export function unionReferences(keep: PageDoc, dissolve: PageDoc): void {
  const a = Array.isArray(keep.data.references) ? keep.data.references : [];
  const b = Array.isArray(dissolve.data.references) ? dissolve.data.references : [];
  const seen = new Set<string>();
  const merged: unknown[] = [];
  for (const r of [...a, ...b]) {
    const key = referenceIdentity(r);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(r);
  }
  keep.data.references = merged;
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
