/**
 * The routing map (ADR-0013): a committed, derived index of the whole wiki at
 * `.codewiki/index.json`. It is the single artifact that
 *
 *   - materializes the reverse index (code file → page ids that cite it),
 *   - carries the navigation forest (each page's parent),
 *   - and serves as the offline contract an external agent reads to navigate
 *     and to detect coverage gaps (ADR-0014).
 *
 * The pages stay the source of truth; this map is a *cache*. It is regenerated
 * on every structural change and is fully rebuildable from page frontmatter at
 * any time (`writeRoutingMap`), so an out-of-band edit only desyncs it until
 * the next rebuild.
 */

import { mkdir, readFile } from "node:fs/promises";
import { splitPage, joinPage } from "@/lib/drift/frontmatter";
import type {
  Capability,
  Frontmatter,
  PageType,
  Provenance,
  Reference,
  Role,
} from "@/lib/wiki/schema";
import { roleOf } from "@/lib/wiki/schema";
import { newPageId } from "@/lib/wiki/id";
import type { ForestNode } from "@/lib/wiki/categories";
import { routingMapPath } from "@/lib/wiki/layout";
import { loadPageDocs, loadWikiPages, setIdentity } from "@/lib/wiki/wiki-pages";
import { canonicalPageUrl } from "@/lib/wiki/page-url";
import { derivePagePurpose, normalizePagePurpose } from "@/lib/wiki/page-purpose";
import { atomicReplace } from "@/lib/wiki/atomic-file";
import { withWikiWrite } from "@/lib/wiki/expand-lock";

// v2 (ADR-0019): added per-page citation units (symbols/files/lines) + the
// `bySymbol` reverse index. v3 (ADR-0025): added the per-page Capability
// layer (`capabilities`) that capability search reads. v4 adds the canonical
// id-bearing reader `url`, separating navigation from the storage slug. v5 adds
// the one-line Page `purpose` used by lifecycle-aware Planning. Bumping the version
// invalidates any older `index.json` so it is rebuilt on next load — the map
// is a derived cache, no migration.
export const ROUTING_MAP_VERSION = 5 as const;

/**
 * The atoms two pages can share for source overlap (ADR-0019). A symbol
 * reference contributes `path#symbol`, a whole-file reference contributes
 * `path`, a line-range reference contributes `path#Lstart-end`. Kept in three
 * lists (rather than one tagged list) so consumers can match hierarchically —
 * a whole-`file` unit subsumes that path's symbol/line units.
 */
export type CitationUnits = {
  /** `path#symbol` for every `kind:"symbol"` reference. */
  symbols: string[];
  /** `path` for every whole-file (`kind:"file"`) reference. */
  files: string[];
  /** `path#Lstart-end` for every `kind:"lines"` reference. */
  lines: string[];
};

/** Stable key for a symbol citation unit. */
export function symbolUnit(path: string, symbol: string): string {
  return `${path}#${symbol}`;
}

/** Stable key for a line-range citation unit. */
export function linesUnit(path: string, lines: readonly [number, number]): string {
  return `${path}#L${lines[0]}-${lines[1]}`;
}

/** Derive a page's citation units from its frontmatter references. */
export function citationUnits(refs: Reference[]): CitationUnits {
  const symbols: string[] = [];
  const files: string[] = [];
  const lines: string[] = [];
  for (const r of refs) {
    if (r.kind === "symbol") symbols.push(symbolUnit(r.path, r.symbol));
    else if (r.kind === "lines") lines.push(linesUnit(r.path, r.lines));
    else files.push(r.path);
  }
  return {
    symbols: distinct(symbols).sort(),
    files: distinct(files).sort(),
    lines: distinct(lines).sort(),
  };
}

/** One page as the pure builder sees it — already parsed off disk. */
export type PageInput = {
  id: string;
  slug: string;
  title: string;
  type: PageType;
  /** Durable or deterministically-derived one-line job of this Page. */
  purpose?: string;
  /** Structural role (ADR-0032); absent ⇒ inferred by {@link roleOf}. */
  role?: Role | null;
  parent: string | null;
  provenance: Provenance | null;
  /** Distinct code file paths this page cites (across all reference kinds). */
  referencePaths: string[];
  /**
   * This page's citation units (ADR-0019). Optional: a caller that only tracks
   * file-level citations (no symbol/line granularity) may omit it, and absence
   * means "no symbol/line units" — the map degrades to file-level overlap for
   * that page. The disk builder (`pageInputsFromDisk`) always supplies it, so in
   * production the units are present; the option is the file-level escape hatch.
   */
  units?: CitationUnits;
  /**
   * The page's authored reuse surface (ADR-0025). Optional for the same reason
   * as `units`: absence means "no capabilities", which is true of every page
   * generated before the field existed and of most non-Module pages.
   */
  capabilities?: Capability[];
};

export type RoutingMapEntry = {
  id: string;
  slug: string;
  /** Location within `.codewiki/` (flat `<slug>.mdx` until on-disk nesting lands). */
  path: string;
  /** Canonical id-bearing reader permalink; `slug` remains the storage key. */
  url: string;
  title: string;
  type: PageType;
  /** One-line Page job; guaranteed by the builder even for legacy Pages. */
  purpose: string;
  /**
   * Resolved structural role (ADR-0032). Optional for back-compat with
   * hand-built entries; the builder always fills it and consumers read it
   * through {@link roleOf}, so an absent value still resolves correctly.
   */
  role?: Role;
  parent: string | null;
  provenance: Provenance | null;
  references: string[];
  /** `path#symbol` units this page cites (ADR-0019). */
  symbols: string[];
  /** Whole-file (`path`) units this page cites (ADR-0019). */
  files: string[];
  /** `path#Lstart-end` units this page cites (ADR-0019). */
  lines: string[];
  /** The page's authored reuse surface (ADR-0025) — what capability search reads. */
  capabilities: Capability[];
};

export type RoutingMap = {
  version: typeof ROUTING_MAP_VERSION;
  pages: RoutingMapEntry[];
  /** Reverse index: code file path → ids of pages that cite it. */
  byFile: Record<string, string[]>;
  /** Reverse index: `path#symbol` → ids of pages that cite that symbol (ADR-0019). */
  bySymbol: Record<string, string[]>;
};

/** A Capability as it crosses the wire to an agent: the intent surface without
 *  the drift hashes (those are drift-internal — see {@link slimRoutingMap}). */
export type SlimCapability = Omit<Capability, "body_hash" | "signature_hash">;

/** One page in the slimmed map — identity, forest position, cited files, and
 *  reuse surface; the derived citation units are dropped. */
export type SlimRoutingMapEntry = {
  id: string;
  slug: string;
  path: string;
  url: string;
  title: string;
  type: PageType;
  purpose: string;
  /** Resolved structural role (ADR-0032) — part of the agent-facing contract. */
  role?: Role;
  parent: string | null;
  provenance: Provenance | null;
  references: string[];
  capabilities: SlimCapability[];
};

/** The projection {@link slimRoutingMap} returns — a map with the reverse
 *  indexes and per-page unit scaffolding removed. */
export type SlimRoutingMap = {
  version: typeof ROUTING_MAP_VERSION;
  pages: SlimRoutingMapEntry[];
};

/**
 * Project the full map down to what an agent needs to *navigate* — the shape
 * the Live endpoint's `get_routing_map` returns. It drops three things that are
 * token-heavy but agent-irrelevant, with no loss of navigation or capability
 * accuracy:
 *
 *   - the reverse indexes (`byFile`/`bySymbol`) — a server-side lookup an agent
 *     reaches through `get_source`'s `citedBy`, never by scanning the index;
 *   - the per-page citation *units* (`symbols`/`files`/`lines`) — derived
 *     overlap scaffolding for server-side relatedness, not something an agent
 *     reads; the file-level `references` list is kept;
 *   - the capability drift hashes (`body_hash`/`signature_hash`) — drift is
 *     classified server-side and capability search already returns a `stale`
 *     flag, so the raw hashes are dead weight here.
 *
 * The committed `index.json` keeps every field (it is the complete offline
 * contract, hashes and all); this only trims the agent-facing payload. ~77%
 * smaller on a typical wiki.
 */
export function slimRoutingMap(map: RoutingMap): SlimRoutingMap {
  return {
    version: map.version,
    pages: map.pages.map((p) => ({
      id: p.id,
      slug: p.slug,
      path: p.path,
      url: p.url,
      title: p.title,
      type: p.type,
      purpose: p.purpose,
      role: p.role,
      parent: p.parent,
      provenance: p.provenance,
      references: p.references,
      capabilities: p.capabilities.map(({ path, symbol, purpose, status }) => ({
        path,
        symbol,
        purpose,
        status,
      })),
    })),
  };
}

/**
 * Reverse-index lookup (CONTEXT.md): the pages that cite a code file, answered
 * from the map's materialized `byFile` index instead of re-scanning every
 * page's references. Shared by the Source window adapters (`/api/source`, the
 * Live endpoint's `get_source`); `excludeSlug` drops the page the caller is
 * already on.
 */
export function citingPages(
  map: RoutingMap,
  posixPath: string,
  excludeSlug: string | null = null,
): { id: string; slug: string; title: string }[] {
  const byId = new Map(map.pages.map((p) => [p.id, p]));
  const out: { id: string; slug: string; title: string }[] = [];
  for (const id of map.byFile[posixPath] ?? []) {
    const page = byId.get(id);
    if (!page || page.slug === excludeSlug) continue;
    out.push({ id: page.id, slug: page.slug, title: page.title });
  }
  return out;
}

/**
 * Load-or-build the map and answer the reverse-index lookup in one call — the
 * "which pages cite this file" composition both Source-window adapters share
 * (`/api/source` and the Live endpoint's `get_source`). `excludeSlug` drops the
 * page the caller is already on. Keeping it here means the two adapters can't
 * drift on how they enrich a window with its citers.
 */
export async function citingPagesFor(
  wikiDir: string,
  posixPath: string,
  excludeSlug: string | null = null,
): Promise<{ id: string; slug: string; title: string }[]> {
  return citingPages(await loadOrBuildRoutingMap(wikiDir), posixPath, excludeSlug);
}

function distinct(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    if (!seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

/** Code file paths a page's frontmatter `references:` point at, de-duplicated. */
export function referencePaths(fm: Frontmatter): string[] {
  return distinct(fm.references.map((r) => r.path));
}

/**
 * Pure: assemble a routing map from already-parsed page inputs. Pages are
 * emitted in slug order so the map (and its git diff) is stable; `byFile`
 * lists citing page ids in that same order.
 */
export function buildRoutingMap(pages: PageInput[]): RoutingMap {
  const entries: RoutingMapEntry[] = pages
    .map((p) => ({
      id: p.id,
      slug: p.slug,
      path: `${p.slug}.mdx`,
      url: canonicalPageUrl(p),
      title: p.title,
      type: p.type,
      purpose: derivePagePurpose({ purpose: p.purpose, title: p.title }),
      role: roleOf(p),
      parent: p.parent,
      provenance: p.provenance,
      references: distinct(p.referencePaths),
      symbols: p.units?.symbols ?? [],
      files: p.units?.files ?? [],
      lines: p.units?.lines ?? [],
      capabilities: p.capabilities ?? [],
    }))
    .sort((a, b) => a.slug.localeCompare(b.slug));

  // Reverse indexes: citing page ids appear in slug order (entries are sorted),
  // matching how `byFile` orders them, so the map's git diff stays stable.
  const byFile: Record<string, string[]> = {};
  const bySymbol: Record<string, string[]> = {};
  for (const entry of entries) {
    for (const file of entry.references) {
      (byFile[file] ??= []).push(entry.id);
    }
    for (const sym of entry.symbols) {
      (bySymbol[sym] ??= []).push(entry.id);
    }
  }
  return { version: ROUTING_MAP_VERSION, pages: entries, byFile, bySymbol };
}

/**
 * Project the map onto the forest view the structural invariant checker reads
 * (`validateForest`, ADR-0032): identity, resolved role, parent pointer, and how
 * many references the page carries. The map is the right input because it is
 * exactly what the sidebar derives its forest from — a violation here is a
 * violation the reader will see.
 */
export function forestNodes(map: RoutingMap): ForestNode[] {
  return map.pages.map((page) => ({
    id: page.id,
    label: page.slug,
    role: roleOf(page),
    parent: page.parent,
    referenceCount: page.references.length,
  }));
}

/**
 * Read every page off disk into the builder's input shape. Pages without an
 * `id` are skipped (run `ensurePageIds` first); unparseable pages are skipped,
 * not thrown — the map degrades gracefully like the other wiki sweeps.
 */
export async function pageInputsFromDisk(wikiDir: string): Promise<PageInput[]> {
  const out: PageInput[] = [];
  for (const page of await loadWikiPages(wikiDir)) {
    const fm = page.frontmatter;
    if (!fm?.id) continue;
    out.push({
      id: fm.id,
      slug: page.slug,
      title: fm.title,
      type: fm.type,
      purpose: derivePagePurpose({ purpose: fm.purpose, body: page.body, title: fm.title }),
      role: fm.role ?? null,
      parent: fm.parent ?? null,
      provenance: fm.provenance ?? null,
      referencePaths: referencePaths(fm),
      units: citationUnits(fm.references),
      capabilities: fm.capabilities,
    });
  }
  return out;
}

/** In-flight rebuild per map path — the tail of the serialization chain. */
const rebuilds = new Map<string, Promise<RoutingMap>>();

async function rebuildRoutingMap(wikiDir: string): Promise<RoutingMap> {
  const map = buildRoutingMap(await pageInputsFromDisk(wikiDir));
  await mkdir(wikiDir, { recursive: true });
  await atomicReplace(routingMapPath(wikiDir), JSON.stringify(map, null, 2) + "\n");
  return map;
}

/** Serialize same-map rebuilds within this process. See {@link writeRoutingMap}. */
async function serializedRebuild(wikiDir: string): Promise<RoutingMap> {
  const key = routingMapPath(wikiDir);
  const prior = rebuilds.get(key) ?? Promise.resolve();
  const next = prior.catch(() => {}).then(() => rebuildRoutingMap(wikiDir));
  rebuilds.set(key, next);
  try {
    return await next;
  } finally {
    if (rebuilds.get(key) === next) rebuilds.delete(key);
  }
}

/**
 * Rebuild the routing map from the pages on disk and write it atomically to
 * `.codewiki/index.json`. Returns the map that was written.
 *
 * A rebuild is read-every-page-then-replace, so two overlapping ones are a lost
 * update: the scan that started first can publish last and drop a page written
 * in between — and since a present, current-version map is trusted
 * (`loadOrBuildRoutingMap`), the omission then sticks until the next structural
 * change. Batch generation runs pages concurrently and each one rebuilds, so the
 * overlap is the normal case, not a corner.
 *
 * Two layers keep that from happening. Across processes (the MCP server and the
 * web server are separate ones), the whole rebuild runs under the wiki write
 * lock, taken *outside* the chain below — the page write that preceded it holds
 * the same lock, so the pair is one critical section. Within this process,
 * rebuilds of the same map are additionally **serialized** through the
 * promise-chain-per-path idiom `proposal-backlog.ts` uses, which also covers the
 * case where the lock could not be acquired and a writer proceeded unlocked.
 * The chain sits inside the lock so a queued rebuild can never be waiting on a
 * writer that is itself waiting for the lock.
 */
export async function writeRoutingMap(wikiDir: string): Promise<RoutingMap> {
  return withWikiWrite(wikiDir, () => serializedRebuild(wikiDir));
}

/** Load the committed routing map, or null if it hasn't been built yet. */
export async function loadRoutingMap(wikiDir: string): Promise<RoutingMap | null> {
  try {
    const raw = await readFile(routingMapPath(wikiDir), "utf8");
    const parsed = JSON.parse(raw) as RoutingMap & { version: number };
    if (parsed?.version === ROUTING_MAP_VERSION) return parsed;
    if (parsed?.version === 4 && Array.isArray(parsed.pages)) {
      return {
        ...parsed,
        version: ROUTING_MAP_VERSION,
        pages: parsed.pages.map((page) => ({
          ...page,
          purpose: derivePagePurpose({ title: page.title, purpose: page.purpose }),
        })),
      };
    }
    return null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * The one load-or-build (COD-47). Readers want "the current map"; the map is a
 * cache rebuildable from frontmatter (ADR-0013), so a present, current-version
 * map is trusted and only a missing/old one is rebuilt and persisted. This is
 * the single home for the `loadRoutingMap ?? writeRoutingMap` idiom that used to
 * be copied across readers. Writers still call `writeRoutingMap` directly — they
 * rebuild *because* structure changed, not because the map might be absent.
 *
 * `persist: false` builds the missing map in memory and returns it without
 * creating the wiki directory or writing `index.json` — for a pure *reader*
 * (a GET, a relatedness lookup) that should answer from whatever exists rather
 * than materialize a `.codewiki/` as a side effect of being read. The map is a
 * derived cache either way; the only thing dropped is the caching.
 *
 * Plain core: callers inside a React render should use `ensureRoutingMap`
 * (`wiki-index.ts`) so the load is shared across the request.
 */
export async function loadOrBuildRoutingMap(
  wikiDir: string,
  opts: { persist?: boolean } = {},
): Promise<RoutingMap> {
  const loaded = await loadRoutingMap(wikiDir);
  if (loaded) return loaded;
  if (opts.persist === false) {
    return buildRoutingMap(await pageInputsFromDisk(wikiDir));
  }
  return writeRoutingMap(wikiDir);
}

/**
 * Stamp identity frontmatter (ADR-0013) onto a freshly generated page's MDX:
 * its immutable `id`, its `provenance`, and (optionally) its forest `parent`.
 * Pure — returns the rewritten source. On regen the caller passes the *existing*
 * id so identity survives. A `null` parent clears the key (the page is a root).
 * If the source has no parseable frontmatter it is returned untouched.
 */
export function stampIdentity(
  source: string,
  opts: {
    id: string;
    provenance?: Provenance;
    parent?: string | null;
    role?: Role | null;
    purpose?: string;
  },
): string {
  const split = splitPage(source);
  if (!split) return source;
  split.data.id = opts.id;
  if (opts.provenance !== undefined) split.data.provenance = opts.provenance;
  if (opts.parent !== undefined) {
    if (opts.parent === null) delete split.data.parent;
    else split.data.parent = opts.parent;
  }
  if (opts.role !== undefined) {
    // `content` is the inferred default, so clear the key rather than store it.
    if (opts.role === null || opts.role === "content") delete split.data.role;
    else split.data.role = opts.role;
  }
  if (opts.purpose !== undefined) split.data.purpose = normalizePagePurpose(opts.purpose);
  return joinPage(split.data, split.body);
}

export type StampedId = { slug: string; id: string };

/**
 * Migration (ADR-0013): stamp an immutable `id` on every page that lacks one,
 * and default `provenance` to `outline` (pre-pivot pages all came from the
 * outline pass). Idempotent — a page that already has an id is left untouched.
 * Parent assignment is *not* done here; that's the first Consolidation run
 * (ADR-0015). Returns the pages that were freshly stamped.
 */
export async function ensurePageIds(wikiDir: string): Promise<StampedId[]> {
  const stamped: StampedId[] = [];
  for (const doc of await loadPageDocs(wikiDir)) {
    if (doc.id) continue;

    const id = newPageId();
    setIdentity(doc, {
      id,
      ...(doc.data.provenance === undefined ? { provenance: "outline" } : {}),
    });
    await atomicReplace(doc.path, joinPage(doc.data, doc.body));
    stamped.push({ slug: doc.slug, id });
  }
  return stamped;
}

/**
 * Migration (ADR-0032): stamp an explicit `role` on every page that lacks one,
 * making the axis concrete on pre-role wikis. A legacy `overview` was always an
 * Area root, so it is stamped `role: area`; every other type is left implicit
 * (`content` is the inferred default, so it is never written). Idempotent — a
 * page that already carries a role is untouched. Parenting Areas under Categories
 * is a separate structural pass (the Category rollup), not done here — this only
 * makes {@link roleOf}'s inference explicit so it survives further edits.
 */
export async function ensureRoles(wikiDir: string): Promise<{ slug: string; role: Role }[]> {
  const stamped: { slug: string; role: Role }[] = [];
  for (const doc of await loadPageDocs(wikiDir)) {
    if (doc.data.role !== undefined) continue;
    if (doc.data.type === "overview") {
      doc.data.role = "area";
      await atomicReplace(doc.path, joinPage(doc.data, doc.body));
      stamped.push({ slug: doc.slug, role: "area" });
    }
  }
  return stamped;
}
