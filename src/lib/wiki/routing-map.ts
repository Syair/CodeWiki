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
import { z } from "zod";
import { splitPage, joinPage } from "@/lib/drift/frontmatter";
import type {
  Capability,
  Frontmatter,
  PageType,
  Provenance,
  Reference,
  Role,
} from "@/lib/wiki/schema";
import {
  CapabilitySchema,
  PAGE_TYPES,
  PROVENANCE,
  ROLES,
  roleOf,
} from "@/lib/wiki/schema";
import { newPageId } from "@/lib/wiki/id";
import type { ForestNode } from "@/lib/wiki/categories";
import { routingMapPath } from "@/lib/wiki/layout";
import { loadPageDocs, loadWikiPages, setIdentity } from "@/lib/wiki/wiki-pages";
import {
  canonicalPageUrl,
  pageIdKey,
} from "@/lib/wiki/page-url";
import { derivePagePurpose, normalizePagePurpose } from "@/lib/wiki/page-purpose";
import { atomicReplace } from "@/lib/wiki/atomic-file";
import { withWikiWrite } from "@/lib/wiki/expand-lock";
import { pageCorpusFingerprint } from "@/lib/wiki/search-index";

// v2 (ADR-0019): added per-page citation units (symbols/files/lines) + the
// `bySymbol` reverse index. v3 (ADR-0025): added the per-page Capability
// layer (`capabilities`) that capability search reads. v4 adds the canonical
// id-bearing reader `url`, separating navigation from the storage slug. v5 adds
// the one-line Page `purpose` used by lifecycle-aware Planning. Bumping the version
// invalidates any older `index.json` so it is rebuilt on next load — the map
// is a derived cache, no migration.
export const ROUTING_MAP_VERSION = 5 as const;

type RoutingMapIndexMetadata = {
  /** First-match id keys mapped to their page positions in input order. */
  byId: ReadonlyMap<string, number>;
  /** All positions for overlap candidate narrowing; id lookup still uses byId. */
  byIdAll: ReadonlyMap<string, readonly number[]>;
};

type RoutingMapValidationCacheEntry = {
  map: RoutingMap | null;
  index: RoutingMapIndexMetadata | null;
};

/**
 * The routing map is a committed cache, but it is also the reader's routing
 * contract.  Treating JSON.parse's result as `RoutingMap` (the old behaviour)
 * made a hand-edited or partially-written map look valid until a consumer
 * dereferenced a missing `byFile`, `bySymbol`, or page field.  Keep the
 * persisted boundary typed at runtime, just like the other on-disk caches.
 *
 * `purpose` is optional only for the v4 compatibility reader below; v5 maps
 * must carry it.  `role` remains optional because v4 predates the role axis.
 */
const routingMapEntryFields = {
  id: z.string().min(1),
  slug: z.string().min(1),
  path: z.string().min(1),
  url: z.string().min(1),
  title: z.string().min(1),
  type: z.enum(PAGE_TYPES),
  purpose: z.string().min(1),
  role: z.enum(ROLES).optional(),
  parent: z.string().min(1).nullable(),
  provenance: z.enum(PROVENANCE).nullable(),
  references: z.array(z.string().min(1)),
  symbols: z.array(z.string().min(1)),
  files: z.array(z.string().min(1)),
  lines: z.array(z.string().min(1)),
  capabilities: z.array(CapabilitySchema),
};

const RoutingMapEntrySchema = z.object(routingMapEntryFields);
const LegacyRoutingMapEntrySchema = z.object({
  // The pre-validation v4 reader accepted partial navigation entries. Keep
  // that compatibility boundary lenient and fill the derived fields while
  // migrating to v5; v5 maps use the strict schema above.
  id: z.string().min(1),
  slug: z.string().min(1),
  path: z.string().min(1).optional(),
  url: z.string().min(1),
  title: z.string().min(1),
  type: z.enum(PAGE_TYPES),
  purpose: z.string().min(1).optional(),
  role: z.enum(ROLES).optional(),
  parent: z.string().min(1).nullable().default(null),
  provenance: z.enum(PROVENANCE).nullable().default(null),
  references: z.array(z.string().min(1)).default([]),
  symbols: z.array(z.string().min(1)).default([]),
  files: z.array(z.string().min(1)).default([]),
  lines: z.array(z.string().min(1)).default([]),
  capabilities: z.array(CapabilitySchema).default([]),
});
const ReverseIndexSchema = z.record(z.string(), z.array(z.string()));
const RoutingMapSchema = z.object({
  version: z.literal(ROUTING_MAP_VERSION),
  /** Metadata-only identity of the page corpus this cache describes. */
  corpusFingerprint: z.string().min(1).optional(),
  pages: z.array(RoutingMapEntrySchema),
  byFile: ReverseIndexSchema,
  bySymbol: ReverseIndexSchema,
});
const LegacyRoutingMapSchema = z.object({
  version: z.literal(4),
  corpusFingerprint: z.string().min(1).optional(),
  pages: z.array(LegacyRoutingMapEntrySchema),
  byFile: ReverseIndexSchema,
  bySymbol: ReverseIndexSchema,
});

/**
 * Validation is pure in the exact JSON source bytes, but a map can be large and
 * callers can mutate the returned object. Retain only a few recent source
 * versions and clone every result so one consumer cannot poison another.
 */
export const ROUTING_MAP_VALIDATION_CACHE_MAX = 16;
const routingMapValidationCache = new Map<string, RoutingMapValidationCacheEntry>();
let routingMapValidationCalls = 0;
const routingMapIndexMetadata = new WeakMap<RoutingMap, RoutingMapIndexMetadata>();
let routingMapIndexPageVisits = 0;

function buildRoutingMapIndexMetadata(
  map: RoutingMap,
): RoutingMapIndexMetadata {
  const byId = new Map<string, number>();
  const all = new Map<string, number[]>();
  for (let index = 0; index < map.pages.length; index++) {
    routingMapIndexPageVisits++;
    const id = map.pages[index]?.id;
    if (!id) continue;
    const key = pageIdKey(id);
    if (!byId.has(key)) byId.set(key, index);
    const positions = all.get(key);
    if (positions) positions.push(index);
    else all.set(key, [index]);
  }
  return { byId, byIdAll: all };
}

function validateRoutingMapSource(raw: string): RoutingMapValidationCacheEntry {
  routingMapValidationCalls++;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { map: null, index: null };
  }

  const current = RoutingMapSchema.safeParse(value);
  if (current.success) {
    const map = current.data as RoutingMap;
    return isCoherentRoutingMap(map)
      ? { map, index: buildRoutingMapIndexMetadata(map) }
      : { map: null, index: null };
  }

  const legacy = LegacyRoutingMapSchema.safeParse(value);
  if (!legacy.success) return { map: null, index: null };
  const migrated: RoutingMap = {
    ...legacy.data,
    version: ROUTING_MAP_VERSION,
    pages: legacy.data.pages.map((page) => ({
      ...page,
      path: page.path ?? `${page.slug}.mdx`,
      purpose: derivePagePurpose({ title: page.title, purpose: page.purpose }),
    })),
  };
  return isCoherentRoutingMap(migrated)
    ? { map: migrated, index: buildRoutingMapIndexMetadata(migrated) }
    : { map: null, index: null };
}

function validatedRoutingMap(raw: string): RoutingMap | null {
  const hit = routingMapValidationCache.get(raw);
  if (routingMapValidationCache.has(raw)) {
    routingMapValidationCache.delete(raw);
    routingMapValidationCache.set(raw, hit!);
    if (!hit?.map) return null;
    const cloned = structuredClone(hit.map);
    if (hit.index) routingMapIndexMetadata.set(cloned, hit.index);
    return cloned;
  }
  const parsed = validateRoutingMapSource(raw);
  routingMapValidationCache.set(raw, parsed);
  while (routingMapValidationCache.size > ROUTING_MAP_VALIDATION_CACHE_MAX) {
    const oldest = routingMapValidationCache.keys().next().value;
    if (oldest === undefined) break;
    routingMapValidationCache.delete(oldest);
  }
  if (!parsed.map) return null;
  const cloned = structuredClone(parsed.map);
  if (parsed.index) routingMapIndexMetadata.set(cloned, parsed.index);
  return cloned;
}

/** Test/diagnostic hooks for exact-source validation cache behavior. */
export function _clearRoutingMapValidationCache(): void {
  routingMapValidationCache.clear();
  routingMapValidationCalls = 0;
}

export function _routingMapValidationStatsForTests(): {
  calls: number;
  size: number;
} {
  return { calls: routingMapValidationCalls, size: routingMapValidationCache.size };
}

export function _clearRoutingMapIndexStatsForTests(): void {
  routingMapIndexPageVisits = 0;
}

export function _routingMapIndexStatsForTests(): {
  pageVisits: number;
} {
  return { pageVisits: routingMapIndexPageVisits };
}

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
  /** Name/size/mtimeNs/ctimeNs identity of the page corpus on disk. */
  corpusFingerprint?: string;
  pages: RoutingMapEntry[];
  /** Reverse index: code file path → ids of pages that cite it. */
  byFile: Record<string, string[]>;
  /** Reverse index: `path#symbol` → ids of pages that cite that symbol (ADR-0019). */
  bySymbol: Record<string, string[]>;
};

/** Case-insensitive first-match lookup for an immutable map page id. */
export function routingMapPageById(
  map: RoutingMap,
  id: string,
): RoutingMapEntry | null {
  let metadata = routingMapIndexMetadata.get(map);
  if (!metadata) {
    metadata = buildRoutingMapIndexMetadata(map);
    routingMapIndexMetadata.set(map, metadata);
  }
  const position = metadata.byId.get(pageIdKey(id));
  return position === undefined ? null : map.pages[position] ?? null;
}

/** All page positions for an id key, preserving map order for overlap scans. */
export function routingMapPagePositions(
  map: RoutingMap,
  id: string,
): readonly number[] {
  let metadata = routingMapIndexMetadata.get(map);
  if (!metadata) {
    metadata = buildRoutingMapIndexMetadata(map);
    routingMapIndexMetadata.set(map, metadata);
  }
  const positions = metadata.byIdAll.get(pageIdKey(id));
  return positions ? [...positions] : [];
}

/** Build the two reverse indexes from the page entries in their current order. */
function reverseIndexes(
  pages: readonly Pick<RoutingMapEntry, "id" | "references" | "symbols">[],
): { byFile: Record<string, string[]>; bySymbol: Record<string, string[]> } {
  const byFile: Record<string, string[]> = {};
  const bySymbol: Record<string, string[]> = {};
  for (const entry of pages) {
    for (const file of entry.references) (byFile[file] ??= []).push(entry.id);
    for (const symbol of entry.symbols) (bySymbol[symbol] ??= []).push(entry.id);
  }
  return { byFile, bySymbol };
}

function sameStringRecord(
  actual: Record<string, string[]>,
  expected: Record<string, string[]>,
): boolean {
  const actualKeys = Object.keys(actual);
  const expectedKeys = Object.keys(expected);
  if (actualKeys.length !== expectedKeys.length) return false;
  for (const key of expectedKeys) {
    const actualIds = actual[key];
    const expectedIds = expected[key];
    if (!actualIds || actualIds.length !== expectedIds.length) return false;
    for (let i = 0; i < expectedIds.length; i++) {
      if (actualIds[i] !== expectedIds[i]) return false;
    }
  }
  return true;
}

function hasUniqueValues(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

/**
 * Shape validation catches malformed persisted JSON; this second pass catches
 * a syntactically valid but internally incoherent cache (for example a
 * `byFile` entry that names an id absent from `pages`).  Returning `null` lets
 * the normal load-or-build path reconstruct the cache from page frontmatter.
 */
function isCoherentRoutingMap(map: RoutingMap): boolean {
  const ids = map.pages.map((page) => page.id);
  const slugs = map.pages.map((page) => page.slug);
  if (!hasUniqueValues(ids) || !hasUniqueValues(slugs)) return false;
  for (const page of map.pages) {
    if (
      !hasUniqueValues(page.references) ||
      !hasUniqueValues(page.symbols) ||
      !hasUniqueValues(page.files) ||
      !hasUniqueValues(page.lines)
    ) {
      return false;
    }
  }
  const expected = reverseIndexes(map.pages);
  return (
    sameStringRecord(map.byFile, expected.byFile) &&
    sameStringRecord(map.bySymbol, expected.bySymbol)
  );
}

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
  const out: { id: string; slug: string; title: string }[] = [];
  for (const id of map.byFile[posixPath] ?? []) {
    const page = routingMapPageById(map, id);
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
  // Source windows are read-only GETs.  A missing or stale derived index is
  // rebuilt in memory; never create `.codewiki/` or replace `index.json` as a
  // side effect of opening source.
  return citingPages(
    await loadOrBuildRoutingMapReadOnly(wikiDir),
    posixPath,
    excludeSlug,
  );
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
      // PageInput is also a public pure-builder seam. Normalize units here as
      // well as in the disk adapter so hand-built inputs cannot introduce
      // duplicate reverse-index ids or unstable unit ordering.
      symbols: distinct(p.units?.symbols ?? []).sort(),
      files: distinct(p.units?.files ?? []).sort(),
      lines: distinct(p.units?.lines ?? []).sort(),
      capabilities: p.capabilities ?? [],
    }))
    .sort((a, b) => a.slug.localeCompare(b.slug));

  // Reverse indexes: citing page ids appear in slug order (entries are sorted),
  // matching how `byFile` orders them, so the map's git diff stays stable.
  const { byFile, bySymbol } = reverseIndexes(entries);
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
const ROUTING_MAP_SNAPSHOT_ATTEMPTS = 3;

/**
 * Read a self-consistent page snapshot before publishing a derived map. The
 * metadata fingerprint brackets the page-input load: if an out-of-band writer
 * changes the corpus while pages are being parsed, retry instead of stamping
 * the old inputs with the new fingerprint. A bounded retry keeps a constantly
 * mutating wiki from turning every reader into an unbounded wait.
 */
async function buildStableRoutingMap(wikiDir: string): Promise<RoutingMap> {
  for (let attempt = 0; attempt < ROUTING_MAP_SNAPSHOT_ATTEMPTS; attempt++) {
    const before = await pageCorpusFingerprint(wikiDir);
    const inputs = await pageInputsFromDisk(wikiDir);
    const after = await pageCorpusFingerprint(wikiDir);
    if (before !== after) continue;

    return {
      ...buildRoutingMap(inputs),
      corpusFingerprint: after,
    } satisfies RoutingMap;
  }

  throw new Error(
    `Routing-map rebuild aborted: page corpus changed during all ` +
      `${ROUTING_MAP_SNAPSHOT_ATTEMPTS} snapshot attempts for ${wikiDir}`,
  );
}

async function rebuildRoutingMap(wikiDir: string): Promise<RoutingMap> {
  const map = await buildStableRoutingMap(wikiDir);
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

/**
 * Report a rebuild failure without changing the content-write contract. Page
 * files are authoritative and the map is a rebuildable cache; callers that
 * intentionally use best-effort publication invoke this seam so failures are
 * visible in logs (and, where available, surfaced through their telemetry).
 */
export function reportRoutingMapRebuildFailure(
  context: string,
  error: unknown,
  onReport?: (message: string) => void,
): void {
  const detail = error instanceof Error ? error.message : String(error);
  const message = `Routing-map rebuild failed after ${context}; page content remains on disk and will be retried: ${detail}`;
  console.error(`[routing-map] ${message}`, error);
  onReport?.(message);
}

/** Load the committed routing map, or null if it hasn't been built yet. */
export async function loadRoutingMap(wikiDir: string): Promise<RoutingMap | null> {
  let raw: string;
  try {
    raw = await readFile(routingMapPath(wikiDir), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  // A truncated or hand-edited JSON file is a missing cache, not a reason to
  // take down every reader. The next load-or-build call will atomically heal
  // it from page frontmatter. Validation is memoized by these exact source
  // bytes, never by mtime/fingerprint, and every hit is isolated by cloning.
  return validatedRoutingMap(raw);
}

/**
 * The one load-or-build (COD-47). Readers want "the current map"; the map is a
 * cache rebuildable from frontmatter (ADR-0013), so a present, current-version
 * map is trusted only when its page-corpus fingerprint still matches the
 * metadata on disk; a missing/old/mismatched one is rebuilt and persisted. This is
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
  if (loaded) {
    const fingerprint = await pageCorpusFingerprint(wikiDir);
    if (loaded.corpusFingerprint === fingerprint) return loaded;
  }
  if (opts.persist === false) {
    return buildStableRoutingMap(wikiDir);
  }
  return writeRoutingMap(wikiDir);
}

/**
 * Explicit read-only map access for GETs and other pure readers.  Keeping the
 * non-persisting mode behind a named seam makes accidental cache writes in a
 * request path easy to spot in review.
 */
export async function loadOrBuildRoutingMapReadOnly(
  wikiDir: string,
): Promise<RoutingMap> {
  return loadOrBuildRoutingMap(wikiDir, { persist: false });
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
async function ensurePageIdsUnlocked(wikiDir: string): Promise<StampedId[]> {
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

/** Stamp missing ids as one locked batch and publish the derived map with it. */
export async function ensurePageIds(wikiDir: string): Promise<StampedId[]> {
  return withWikiWrite(wikiDir, async () => {
    const stamped = await ensurePageIdsUnlocked(wikiDir);
    if (stamped.length > 0) await writeRoutingMap(wikiDir);
    return stamped;
  });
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
async function ensureRolesUnlocked(
  wikiDir: string,
): Promise<{ slug: string; role: Role }[]> {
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

/** Stamp legacy roles as one locked batch and publish the map with it. */
export async function ensureRoles(
  wikiDir: string,
): Promise<{ slug: string; role: Role }[]> {
  return withWikiWrite(wikiDir, async () => {
    const stamped = await ensureRolesUnlocked(wikiDir);
    if (stamped.length > 0) await writeRoutingMap(wikiDir);
    return stamped;
  });
}
