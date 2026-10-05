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
 *
 * The committed bytes are a deterministic function of the committed Page bytes
 * (ADR-0013 amendment, 2026-09-23): no absolute path, no stat times, no corpus
 * digest, code point order throughout, LF, and rewritten only when they change.
 * Sorted order confines a wiki PR's diff to the neighborhood of the entries it
 * changed. Two PRs still conflict here when they change the same Page's entry
 * or the reverse-index entry of the same file or symbol, or when their new
 * entries sort into the same place: two new Pages whose slugs fall between the
 * same neighbors or both after the last one, or newly cited files and symbols
 * that land between the same two keys. The conflict is confined to this file,
 * and a rebuild resolves it. Which page metadata the bytes were last verified
 * against is machine-local state, kept in `.cache/routing-map.key`, never in
 * the committed file.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { z } from "zod";
import { joinPage } from "@/lib/drift/frontmatter";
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
import { routingMapKeyPath, routingMapPath } from "@/lib/wiki/layout";
import { loadPageDocs, loadWikiPages, setIdentity } from "@/lib/wiki/wiki-pages";
import {
  canonicalPageUrl,
  pageIdKey,
} from "@/lib/wiki/page-url";
import { derivePagePurpose } from "@/lib/wiki/page-purpose";
import { atomicReplace } from "@/lib/wiki/atomic-file";
import { withWikiWrite } from "@/lib/wiki/expand-lock";
import { pageCorpusFingerprint } from "@/lib/wiki/search-index";
import { ensureWikiCacheDir } from "@/lib/wiki/wiki-dir-hygiene";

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
// Maps written before the 2026-09-23 amendment carry a top-level
// `corpusFingerprint` (absolute wiki path + per-Page stat times). The object
// parse strips unknown keys, so such a file still loads; the fingerprint is
// dropped rather than trusted, and the next persisted rebuild writes the file
// without it. Trust now lives in the machine-local key (`routingMapKeyPath`).
const RoutingMapSchema = z.object({
  version: z.literal(ROUTING_MAP_VERSION),
  pages: z.array(RoutingMapEntrySchema),
  byFile: ReverseIndexSchema,
  bySymbol: ReverseIndexSchema,
});
const LegacyRoutingMapSchema = z.object({
  version: z.literal(4),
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
    symbols: distinct(symbols).sort(compareCodepoints),
    files: distinct(files).sort(compareCodepoints),
    lines: distinct(lines).sort(compareCodepoints),
  };
}

/**
 * Code point order, the one ordering the committed map uses (ADR-0013
 * amendment). `localeCompare` depends on the ICU data and locale of whichever
 * machine rebuilt the map, so two contributors could serialize the same Pages
 * differently and conflict on a file neither of them edited. Plain `<` compares
 * UTF-16 code units, which disagrees with code point order only for astral
 * characters against U+E000–U+FFFF; resolving the code point at the first
 * differing unit settles exactly that case.
 */
export function compareCodepoints(a: string, b: string): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    if (a.charCodeAt(i) === b.charCodeAt(i)) continue;
    return a.codePointAt(i)! < b.codePointAt(i)! ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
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

/**
 * Build the two reverse indexes from the page entries in their current order.
 *
 * Members follow page order, which the builder makes code point order by slug.
 * Keys are emitted in code point order too, so where a newly cited file lands
 * in the committed JSON depends only on its path, never on which Page happened
 * to cite it first or in what order that Page lists its References. (Object
 * key order is insertion order except for integer-like keys, which JavaScript
 * always enumerates first; that exception is still a pure function of the key
 * set, so the bytes stay deterministic.)
 */
function reverseIndexes(
  pages: readonly Pick<RoutingMapEntry, "id" | "references" | "symbols">[],
): { byFile: Record<string, string[]>; bySymbol: Record<string, string[]> } {
  const byFile = new Map<string, string[]>();
  const bySymbol = new Map<string, string[]>();
  const add = (index: Map<string, string[]>, key: string, id: string) => {
    const members = index.get(key);
    if (members) members.push(id);
    else index.set(key, [id]);
  };
  for (const entry of pages) {
    for (const file of entry.references) add(byFile, file, entry.id);
    for (const symbol of entry.symbols) add(bySymbol, symbol, entry.id);
  }
  return { byFile: sortedRecord(byFile), bySymbol: sortedRecord(bySymbol) };
}

function sortedRecord(index: ReadonlyMap<string, string[]>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const key of [...index.keys()].sort(compareCodepoints)) out[key] = index.get(key)!;
  return out;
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
 * emitted in code point order by slug so the map (and its git diff) is the
 * same on every machine; `byFile` lists citing page ids in that same order.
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
      symbols: distinct(p.units?.symbols ?? []).sort(compareCodepoints),
      files: distinct(p.units?.files ?? []).sort(compareCodepoints),
      lines: distinct(p.units?.lines ?? []).sort(compareCodepoints),
      // Capability drift hashes stay in the committed map: it is the complete
      // offline contract (see slimRoutingMap), and capability search's Stale
      // flag (ADR-0025) classifies against them with no git baseline. They sit
      // inside their own Page's entry, so they change only when it does.
      capabilities: p.capabilities ?? [],
    }))
    .sort((a, b) => compareCodepoints(a.slug, b.slug));

  // Reverse indexes: citing page ids appear in slug order (entries are sorted),
  // matching how `byFile` orders them, so the map's git diff stays stable.
  const { byFile, bySymbol } = reverseIndexes(entries);
  return { version: ROUTING_MAP_VERSION, pages: entries, byFile, bySymbol };
}

/**
 * The committed serialization. LF only (JSON.stringify never emits a raw CR),
 * two-space indent, one trailing newline: with the builder's ordering this
 * makes the file a pure function of the Page bytes it was built from.
 */
export function serializeRoutingMap(map: RoutingMap): string {
  return JSON.stringify(map, null, 2) + "\n";
}

/**
 * A checkout may hold the map with CRLF (`core.autocrlf=true` with no
 * `.gitattributes` rule). That is the same map, so it is neither rewritten nor
 * distrusted over line endings alone.
 */
function normalizeEol(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function routingMapDigest(normalized: string): string {
  return createHash("sha256").update(normalized).digest("hex");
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

/** A built map and the page metadata its snapshot was read under. */
type StableBuild = { map: RoutingMap; fingerprint: string };

/**
 * Read a self-consistent page snapshot before publishing a derived map. The
 * metadata fingerprint brackets the page-input load: if an out-of-band writer
 * changes the corpus while pages are being parsed, retry instead of vouching
 * for the old inputs under the new fingerprint. A bounded retry keeps a
 * constantly mutating wiki from turning every reader into an unbounded wait.
 */
async function buildStableRoutingMap(wikiDir: string): Promise<StableBuild> {
  for (let attempt = 0; attempt < ROUTING_MAP_SNAPSHOT_ATTEMPTS; attempt++) {
    const before = await pageCorpusFingerprint(wikiDir);
    const inputs = await pageInputsFromDisk(wikiDir);
    const after = await pageCorpusFingerprint(wikiDir);
    if (before !== after) continue;
    return { map: buildRoutingMap(inputs), fingerprint: after };
  }

  throw new Error(
    `Routing-map rebuild aborted: page corpus changed during all ` +
      `${ROUTING_MAP_SNAPSHOT_ATTEMPTS} snapshot attempts for ${wikiDir}`,
  );
}

/**
 * Bump whenever {@link buildRoutingMap} or {@link serializeRoutingMap} would
 * emit different bytes for the same Pages, so a key minted by an older builder
 * cannot vouch for an `index.json` the current one would not write.
 */
const ROUTING_MAP_KEY_VERSION = 1;

/**
 * The machine-local trust key (`.cache/routing-map.key`). It states one fact:
 * the `index.json` whose EOL-normalized bytes hash to `indexSha256` is the map
 * of the Pages whose metadata fingerprint was `metadataFingerprint`. That fact
 * never goes stale — it can only stop applying — so a key left behind by a
 * failed write, or copied from another checkout, can never make a wrong map
 * trusted: both halves must match what is on disk now.
 */
const RoutingMapKeySchema = z.object({
  version: z.literal(ROUTING_MAP_KEY_VERSION),
  metadataFingerprint: z.string().min(1),
  indexSha256: z.string().regex(/^[0-9a-f]{64}$/),
});
type RoutingMapKey = z.infer<typeof RoutingMapKeySchema>;

async function readRoutingMapKey(wikiDir: string): Promise<RoutingMapKey | null> {
  try {
    const raw = await readFile(routingMapKeyPath(wikiDir), "utf8");
    const parsed = RoutingMapKeySchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    // Missing, unreadable or malformed: no trust, so the caller rebuilds.
    return null;
  }
}

async function writeRoutingMapKey(wikiDir: string, key: RoutingMapKey): Promise<void> {
  try {
    // Self-ignoring: a fresh clone's first persisted read lands here, and its
    // wiki dir may have no hygiene block to ignore `.cache/` (ADR-0023).
    await ensureWikiCacheDir(wikiDir);
    await atomicReplace(routingMapKeyPath(wikiDir), JSON.stringify(key) + "\n");
  } catch {
    // The key is only a shortcut past the next rebuild. Failing to record it
    // costs that rebuild; it cannot fail a write the Pages already made.
  }
}

async function readRoutingMapSource(wikiDir: string): Promise<string | null> {
  try {
    return await readFile(routingMapPath(wikiDir), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

async function rebuildRoutingMap(wikiDir: string): Promise<RoutingMap> {
  const { map, fingerprint } = await buildStableRoutingMap(wikiDir);
  const serialized = serializeRoutingMap(map);
  const onDisk = await readRoutingMapSource(wikiDir);
  // Written only when the map changed. A fresh clone, a checkout or a rebuild
  // on another machine then leaves the committed file (and `git status`)
  // untouched, and a CRLF checkout of an identical map is not churned to LF.
  if (onDisk === null || normalizeEol(onDisk) !== serialized) {
    await mkdir(wikiDir, { recursive: true });
    await atomicReplace(routingMapPath(wikiDir), serialized);
  }
  await writeRoutingMapKey(wikiDir, {
    version: ROUTING_MAP_KEY_VERSION,
    metadataFingerprint: fingerprint,
    indexSha256: routingMapDigest(serialized),
  });
  return map;
}

/**
 * Whether the committed `index.json` is the map its Pages build, read only:
 * nothing is written, not even the trust key. `codewiki index --check` asks
 * it, and so will the Integrity check (ADR-0064), which fails a hand-edited
 * map. A difference in line endings alone is not a difference, as a rebuild
 * never rewrites over one either.
 */
export type RoutingMapCheck = {
  state: "current" | "missing" | "differs";
  /** Pages the rebuilt map holds. */
  pages: number;
};

export async function checkRoutingMap(wikiDir: string): Promise<RoutingMapCheck> {
  const { map } = await buildStableRoutingMap(wikiDir);
  const onDisk = await readRoutingMapSource(wikiDir);
  const pages = map.pages.length;
  if (onDisk === null) return { state: "missing", pages };
  return {
    state: normalizeEol(onDisk) === serializeRoutingMap(map) ? "current" : "differs",
    pages,
  };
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
 * `.codewiki/index.json` — only when its bytes change — then record the
 * machine-local trust key. Returns the map that was built.
 *
 * A rebuild is read-every-page-then-replace, so two overlapping ones are a lost
 * update: the scan that started first can publish last and drop a page written
 * in between, and the committed file then omits it until something rebuilds
 * again. Batch generation runs pages concurrently and each one rebuilds, so the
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
  const raw = await readRoutingMapSource(wikiDir);
  if (raw === null) return null;
  // A truncated or hand-edited JSON file — including one left with merge
  // conflict markers — is a missing cache, not a reason to take down every
  // reader. The next load-or-build call will atomically heal it from page
  // frontmatter. Validation is memoized by these exact source bytes, never by
  // mtime/fingerprint, and every hit is isolated by cloning.
  return validatedRoutingMap(raw);
}

/**
 * In-process builds for readers that may not persist (`persist: false`), keyed
 * by wiki dir and valid for one metadata fingerprint. The read-only Live
 * endpoint cannot record a trust key, and a fresh clone has none, so without
 * this every call would re-parse every Page to re-derive the same map.
 */
type ReadOnlyBuild = StableBuild & { index: RoutingMapIndexMetadata };
const ROUTING_MAP_READ_ONLY_MEMO_MAX = 16;
const readOnlyBuilds = new Map<string, ReadOnlyBuild>();
const readOnlyInFlight = new Map<string, Promise<ReadOnlyBuild>>();

function isolatedCopy(build: ReadOnlyBuild): RoutingMap {
  const cloned = structuredClone(build.map);
  routingMapIndexMetadata.set(cloned, build.index);
  return cloned;
}

function rememberReadOnlyBuild(wikiDir: string, build: ReadOnlyBuild): void {
  readOnlyBuilds.delete(wikiDir);
  readOnlyBuilds.set(wikiDir, build);
  while (readOnlyBuilds.size > ROUTING_MAP_READ_ONLY_MEMO_MAX) {
    const oldest = readOnlyBuilds.keys().next().value;
    if (oldest === undefined) break;
    readOnlyBuilds.delete(oldest);
  }
}

async function readOnlyRoutingMap(
  wikiDir: string,
  fingerprint: string,
): Promise<RoutingMap> {
  const hit = readOnlyBuilds.get(wikiDir);
  if (hit?.fingerprint === fingerprint) {
    rememberReadOnlyBuild(wikiDir, hit);
    return isolatedCopy(hit);
  }

  // Share a build only between callers that observed the same metadata, so a
  // reader that has already seen a newer corpus never attaches to an older
  // snapshot's build.
  const flightKey = `${wikiDir}\0${fingerprint}`;
  let pending = readOnlyInFlight.get(flightKey);
  if (!pending) {
    pending = buildStableRoutingMap(wikiDir).then((build) => {
      const entry = { ...build, index: buildRoutingMapIndexMetadata(build.map) };
      rememberReadOnlyBuild(wikiDir, entry);
      return entry;
    });
    readOnlyInFlight.set(flightKey, pending);
    pending
      .finally(() => {
        if (readOnlyInFlight.get(flightKey) === pending) {
          readOnlyInFlight.delete(flightKey);
        }
      })
      .catch(() => {});
  }
  return isolatedCopy(await pending);
}

/** Test hook: forget every in-process read-only build. */
export function _clearRoutingMapReadOnlyMemo(): void {
  readOnlyBuilds.clear();
  readOnlyInFlight.clear();
}

/**
 * The one load-or-build (COD-47). Readers want "the current map"; the map is a
 * cache rebuildable from frontmatter (ADR-0013), so the committed `index.json`
 * is trusted only when the machine-local key says its exact bytes were built
 * from Pages with the metadata on disk now (ADR-0013 amendment, 2026-09-23).
 * A missing/old/mismatched map, or one with no key — every fresh clone — is
 * rebuilt; the persisted form rewrites `index.json` only if the rebuild differs
 * from it and then records the key. This is the single home for the
 * `loadRoutingMap ?? writeRoutingMap` idiom that used to be copied across
 * readers. Writers still call `writeRoutingMap` directly — they rebuild
 * *because* structure changed, not because the map might be absent.
 *
 * `persist: false` builds the missing map in memory and returns it without
 * creating the wiki directory, writing `index.json`, or writing the key — for
 * a pure *reader* (a GET, a relatedness lookup, every Live endpoint read,
 * which `CODEWIKI_MCP_READONLY` promises leaves the wiki dir untouched). It
 * still reads an existing key, and otherwise reuses one in-process build per
 * metadata fingerprint, so repeated reads of an unchanged wiki parse it once.
 *
 * Plain core: callers inside a React render should use `ensureRoutingMap`
 * (`wiki-index.ts`) so the load is shared across the request.
 */
export async function loadOrBuildRoutingMap(
  wikiDir: string,
  opts: { persist?: boolean } = {},
): Promise<RoutingMap> {
  // Order matters against a concurrent writer, which replaces the Page, then
  // `index.json`, then the key: reading the map before the metadata and the
  // key last means any interleaving that mixes old and new state fails one of
  // the two comparisons and falls through to a rebuild.
  const source = await readRoutingMapSource(wikiDir);
  const fingerprint = await pageCorpusFingerprint(wikiDir);
  if (source !== null) {
    const key = await readRoutingMapKey(wikiDir);
    if (
      key?.metadataFingerprint === fingerprint &&
      key.indexSha256 === routingMapDigest(normalizeEol(source))
    ) {
      const trusted = validatedRoutingMap(source);
      if (trusted) return trusted;
    }
  }
  if (opts.persist === false) return readOnlyRoutingMap(wikiDir, fingerprint);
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
