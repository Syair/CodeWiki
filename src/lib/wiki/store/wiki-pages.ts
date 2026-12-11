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
 * So does the corpus's identity (`pageCorpusFingerprint`) and what is built on
 * it — a fingerprint-bracketed snapshot and a per-corpus cache — so every
 * derived index agrees on when a Page changed.
 *
 * React-free on purpose: the MCP server bundles modules that reach here, so the
 * `cache()`-wrapped variant lives in `wiki-index.ts`, not here.
 */

import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { parseFrontmatterScalars, splitPage } from "@/lib/wiki/page/frontmatter";
import { mapBounded } from "@/lib/util/async";
import { LruMap, VersionedCache } from "@/lib/util/memo";
import { pagePath } from "./layout";
import {
  PAGE_TYPES,
  ReferenceSchema,
  referenceUnitKey,
  roleOf,
  type PageType,
  type Role,
} from "@/lib/wiki/page/schema";
import type { Frontmatter } from "@/lib/wiki/page/schema";
import {
  listSlugs,
  readPage,
  type PageSummary,
} from "./read";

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
   * against (Monotone capture), and the bytes `publish` checks the
   * Page still holds before it writes. A transaction that edits one Page
   * twice folds both edits into one write under the stronger intent, so a
   * Page is always judged against the bytes it held when the transaction
   * read it.
   */
  source: string | null;
};

/** Read fan-out: enough to keep the disk busy, bounded so a big wiki can't EMFILE. */
const READ_CONCURRENCY = 32;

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
const parseCache = new LruMap<
  string,
  { frontmatter: Frontmatter; data: Record<string, unknown>; body: string } | null
>(PARSE_CACHE_MAX);

function parseRead(
  source: string,
): { frontmatter: Frontmatter; data: Record<string, unknown>; body: string } | null {
  const key = createHash("sha1").update(source).digest("hex");
  const hit = parseCache.get(key);
  if (hit !== undefined) return hit;

  const split = splitPage(source);
  // A page that doesn't parse is memoized as such — the failure is a pure
  // function of the same bytes, and re-running yaml on it every sweep is waste.
  const parsed = split
    ? { frontmatter: split.frontmatter, data: split.data, body: split.body }
    : null;
  parseCache.set(key, parsed);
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
export async function loadWikiPages(wikiDir: string, read?: typeof readPage): Promise<LoadedPage[]> {
  const slugs = await listSlugs(wikiDir);
  const pages = await mapBounded(
    slugs, READ_CONCURRENCY, (slug) => loadWikiPage(slug, wikiDir, read),
    read && { settle: "all" },
  );
  return pages.filter((page): page is LoadedPage => page !== null);
}

/**
 * One Page in the read view, or null when no readable file holds it: the
 * single-Page form of {@link loadWikiPages}, sharing its parse memo and its
 * "unparseable frontmatter reads as null" rule.
 */
export async function loadWikiPage(slug: string, wikiDir: string, read = readPage): Promise<LoadedPage | null> {
  const raw = await read(slug, wikiDir);
  if (!raw) return null;
  const split = parseRead(raw.source);
  return {
    slug: raw.slug,
    source: raw.source,
    frontmatter: split?.frontmatter ?? null,
    body: split?.body ?? null,
    id: split?.frontmatter.id ?? null,
  };
}

/** Bump when {@link pageCorpusFingerprint} would hash the same corpus differently. */
const PAGE_CORPUS_FINGERPRINT_VERSION = 1;
const FINGERPRINT_CONCURRENCY = 32;

/**
 * The corpus's identity from directory names and file metadata alone, without
 * parsing a Page. A changed filename (create/remove/move), byte length, or
 * nanosecond mtime moves it; `ctimeNs` closes the common same-size rewrite on
 * filesystems whose mtime precision is coarser than a request interval. Every
 * derived index (the Routing map's trust key, the search index, the body
 * corpus, a planning snapshot) keys on it, so they agree on when a Page on
 * disk changed.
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
  hash.update(String(PAGE_CORPUS_FINGERPRINT_VERSION)).update("\0").update(wikiDir);
  for (const stamp of stamps) hash.update("\0").update(stamp);
  return hash.digest("hex");
}

/**
 * `load` bracketed by the corpus fingerprint: the fingerprint it read under
 * when the corpus held still across the whole read, or null when a writer
 * moved it meanwhile — a value that must not be vouched for under either.
 */
export async function readStableSnapshot<T>(
  wikiDir: string,
  load: () => Promise<T>,
): Promise<{ value: T; fingerprint: string | null }> {
  const before = await pageCorpusFingerprint(wikiDir);
  const value = await load();
  const after = await pageCorpusFingerprint(wikiDir);
  return { value, fingerprint: before === after ? after : null };
}

/**
 * A value derived from a wiki dir's Pages, kept per wiki dir for one corpus
 * fingerprint and rebuilt when the Pages move (see {@link VersionedCache}).
 * `version` replaces the fingerprint when the caller already holds a better
 * identity (the bytes of a corpus it loaded); `versionOf` names the one a
 * build actually read, when it re-read a newer corpus.
 */
type CorpusCache<T> = {
  load(
    wikiDir: string,
    build: (wikiDir: string) => Promise<T>,
    opts?: { version?: string; versionOf?: (value: T) => string },
  ): Promise<T>;
  clear(): void;
};

export function createCorpusCache<T>(maxTargets: number): CorpusCache<T> {
  const cache = new VersionedCache<T>(maxTargets);
  return {
    async load(wikiDir, build, opts) {
      const target = resolve(wikiDir);
      const version = opts?.version ?? (await pageCorpusFingerprint(target));
      return cache.load(target, version, () => build(target), opts?.versionOf);
    },
    clear: () => cache.clear(),
  };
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
  const docs = await mapBounded(await listSlugs(wikiDir), READ_CONCURRENCY, read);
  return docs.filter((doc): doc is PageDoc => doc !== null);
}

/** A doc's parent in the navigation forest, or null for a root. */
export function docParent(doc: Pick<PageDoc, "data">): string | null {
  return typeof doc.data.parent === "string" ? doc.data.parent : null;
}

/** A doc's structural role, read off the raw frontmatter it carries. */
export function docRole(doc: Pick<PageDoc, "data">): Role {
  return roleOf({ type: doc.data.type as PageType, role: doc.data.role as Role | undefined });
}

/** Re-parent a page in the navigation forest; `null` makes it a root. */
export function setParent(doc: PageDoc, parentId: string | null): void {
  if (parentId === null) delete doc.data.parent;
  else doc.data.parent = parentId;
}

/** Stamp identity frontmatter onto a doc. */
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
 * the merge half of Consolidation.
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
