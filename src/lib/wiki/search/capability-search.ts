/**
 * **Capability search** (CONTEXT.md, ADR-0025) — the Live endpoint's "does
 * something already do X?" query, answered over the Capability layer of the
 * routing map. The retrieval counterpart to Expansion's dedup-at-source: it
 * prevents duplicate *logic* the way dedup prevents duplicate *pages*.
 *
 * Matching is lexical over the authored intent-prose (v1, ADR-0025 — the
 * synonyms live in the prose because they were authored in; embeddings are a
 * deferred recall upgrade), reusing the same tokenize/overlap primitives as
 * the other text-based finds (`title-match.ts`). The symbol name is folded
 * into the token set camel-split, so a caller who guesses the name still hits.
 *
 * Drift governs what search returns (ADR-0025): each hit's underlying symbol
 * Reference is classified through the one drift rule (`classifyReference`,
 * via `checkReference` — no parallel drift logic). **Broken** capabilities
 * are suppressed — a pointer to code that no longer exists is worse than no
 * result — and **stale** ones are returned flagged so the caller verifies
 * against the live Source window before reuse. A hit whose owning Page holds
 * evidence newer than this checkout (**Checkout behind**, ADR-0059) is never
 * compared, so it is returned unverifiable and flagged, never suppressed: only
 * a compared Broken proves the code is gone.
 *
 * Results are **deduplicated by `path#symbol`** (ADR-0026): capability
 * authoring is no longer Module-only, so one reusable function can be
 * documented — and described — by several pages; search returns it once.
 *
 * The pure matcher (`searchCapabilities`) is fixture-testable; the I/O
 * wrapper (`capabilitySearchHits`) is what the MCP operation calls.
 */

import { pageEvidenceValues } from "@/lib/drift/baseline";
import {
  checkReference,
  COMPARED,
  createSweepResolver,
  referencePlacement,
  type FileCache,
  type RefPlacement,
  type RefStatus,
} from "@/lib/drift/check";
import { splitPage } from "@/lib/drift/frontmatter";
import { type SymbolResolver } from "@/lib/drift/symbol-index";
import type { GitPort } from "@/lib/git";
import { openEvidencePlacement, type EvidencePlacement } from "@/lib/wiki/citations/evidence-placement";
import type { Placement } from "@/lib/wiki/citations/placement-summary";
import { readPage } from "@/lib/wiki/page/read";
import {
  capabilityReference,
  referenceUnitKey,
  type Capability,
  type CapabilityStatus,
  type Frontmatter,
} from "@/lib/wiki/page/schema";
import {
  loadOrBuildRoutingMapReadOnly,
  symbolUnit,
  type RoutingMap,
  type RoutingMapEntry,
} from "@/lib/wiki/page/routing-map";
import { overlapCoefficient, tokenize } from "@/lib/wiki/links/title-match";

/** A capability scored against the query, with its owning page. */
export type ScoredCapability = {
  entry: RoutingMapEntry;
  capability: Capability;
  score: number;
};

/** Split camelCase / PascalCase / snake_case symbol names into words. */
function symbolWords(symbol: string): string {
  return symbol
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_-]+/g, " ");
}

/** The token set a capability is matched on: intent-prose + camel-split name. */
export function capabilityTokens(cap: Capability): Set<string> {
  return tokenize(`${cap.purpose} ${symbolWords(cap.symbol)}`);
}

/**
 * Pure: rank the map's capabilities against a free-text query. Same shape and
 * thresholds as `findRelated` — overlap coefficient, ties broken
 * deterministically (by page slug, then symbol).
 *
 * Deduplicated by `path#symbol` (ADR-0026): when several pages document the
 * same reusable function, only one hit survives — the deterministic winner is
 * the first after sorting, i.e. highest score, then owning page slug, then
 * symbol.
 */
export function searchCapabilities(
  map: RoutingMap,
  query: string,
  opts: { limit?: number; minScore?: number } = {},
): ScoredCapability[] {
  const limit = opts.limit ?? 8;
  const minScore = opts.minScore ?? 0.2;
  const q = tokenize(query);
  const scored: ScoredCapability[] = [];
  for (const entry of map.pages) {
    for (const capability of entry.capabilities) {
      const score = overlapCoefficient(q, capabilityTokens(capability));
      if (score >= minScore) scored.push({ entry, capability, score });
    }
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.entry.slug.localeCompare(b.entry.slug) ||
      a.capability.symbol.localeCompare(b.capability.symbol),
  );
  // Dedup by path#symbol (ADR-0026). The sort above already put the winning
  // instance of each symbol first, so first-seen wins.
  const seen = new Set<string>();
  const deduped: ScoredCapability[] = [];
  for (const item of scored) {
    const key = symbolUnit(item.capability.path, item.capability.symbol);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  return deduped.slice(0, limit);
}

/** One capability-search result as the Live endpoint returns it. */
export type CapabilityHit = {
  path: string;
  symbol: string;
  purpose: string;
  /** `internal` means: export that function and call it — don't rewrite it. */
  status: CapabilityStatus;
  /** The wiki page that authored this capability. */
  page: { slug: string; title: string };
  score: number;
  /** Full drift outcome; Unknown is surfaced rather than treated as current. */
  driftState: RefStatus;
  /** True only when the captured evidence was verifiable (Fresh or Stale). */
  verifiable: boolean;
  /**
   * True when the symbol's code changed since the purpose was written
   * (ADR-0002 stale) — verify with a Source window before reusing. Broken
   * capabilities never appear at all.
   */
  stale: boolean;
  /**
   * True when the owning Page's evidence is newer than this checkout, so the
   * symbol was not compared (ADR-0059): `driftState` is unknown and the hit
   * unverifiable until the checkout catches up.
   */
  checkoutBehind: boolean;
};

export const CAPABILITY_SEARCH_MAX = 50;
const CAPABILITY_REFERENCE_CONCURRENCY = 8;

/**
 * Each owning Page's frontmatter, read and split once per distinct slug. A
 * Page that no longer reads (deleted or malformed since the map was built)
 * contributes no evidence values, so its hits are compared as before.
 */
async function owningPages(
  wikiDir: string,
  slugs: readonly string[],
): Promise<Map<string, Frontmatter>> {
  const pages = new Map<string, Frontmatter>();
  await Promise.all(
    [...new Set(slugs)].map(async (slug) => {
      const raw = await readPage(slug, wikiDir).catch(() => null);
      const split = raw ? splitPage(raw.source) : null;
      if (split) pages.set(slug, split.frontmatter);
    }),
  );
  return pages;
}

/**
 * The placement of one hit: its owning Page's anchor, plus the `located_at`
 * of the Page's Reference to the same citation unit, when it cites one.
 */
function hitPlacement(
  capability: Capability,
  frontmatter: Frontmatter | undefined,
  placed: ReadonlyMap<string, Placement>,
): RefPlacement {
  if (!frontmatter) return COMPARED;
  const unit = referenceUnitKey(capabilityReference(capability));
  const cited = frontmatter.references.find((ref) => referenceUnitKey(ref) === unit);
  return referencePlacement(frontmatter, cited ?? {}, placed);
}

/**
 * Capability search over the wiki at `wikiDir`, drift-checked against the
 * source at `cwd`. Scores more candidates than the limit, drops the Broken
 * ones, then trims — so suppression doesn't starve the result list when
 * enough live candidates exist. `resolver` is injectable for tests, like
 * `checkPageDrift`'s, and so is `placement`, which production opens once per
 * request, and only when something matched.
 */
export async function capabilitySearchHits(
  cwd: string,
  wikiDir: string,
  query: string,
  opts: {
    limit?: number;
    resolver?: SymbolResolver;
    /** Build one resolver for this request when the caller needs a production seam. */
    resolverFactory?: () => SymbolResolver;
    files?: FileCache;
    placement?: EvidencePlacement;
    git?: GitPort;
  } = {},
): Promise<CapabilityHit[]> {
  const limit = Math.max(1, Math.min(CAPABILITY_SEARCH_MAX, opts.limit ?? 8));
  const map = await loadOrBuildRoutingMapReadOnly(wikiDir);
  // Over-fetch before suppression: broken hits are dropped below.
  const scored = searchCapabilities(map, query, { limit: limit * 2 });
  if (scored.length === 0) return [];

  // Each distinct owning Page is read once (at most 2 x limit), and every
  // value they hold is placed in one call against one placement.
  const [placement, pages] = await Promise.all([
    opts.placement ?? openEvidencePlacement({ cwd, wikiDir }, opts.git ? { git: opts.git } : {}),
    owningPages(
      wikiDir,
      scored.map((item) => item.entry.slug),
    ),
  ]);
  const placed = await placement.place([...new Set([...pages.values()].flatMap(pageEvidenceValues))]);

  // All references in one request share both the bounded source-file cache
  // and a resolver index.  Work is parallel but indexed assignment preserves
  // the pure matcher order, so suppression cannot reorder ties.
  const files: FileCache = opts.files ?? new Map();
  const resolver =
    opts.resolver ?? (opts.resolverFactory ? opts.resolverFactory() : createSweepResolver());
  const drifts = new Array<{ status: RefStatus; behind: boolean }>(scored.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let index = next++; index < scored.length; index = next++) {
      const item = scored[index];
      // No git baseline (`changed: null`): captured hashes are the source of
      // truth, exactly as in the serial implementation.
      const drift = await checkReference(
        capabilityReference(item.capability),
        null,
        cwd,
        resolver,
        hitPlacement(item.capability, pages.get(item.entry.slug), placed),
        files,
      );
      drifts[index] = {
        status: drift.status,
        behind: drift.notCompared?.cause === "checkout-behind",
      };
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(CAPABILITY_REFERENCE_CONCURRENCY, scored.length) },
      worker,
    ),
  );

  return scored
    .map(({ entry, capability, score }, index) => ({
      path: capability.path,
      symbol: capability.symbol,
      purpose: capability.purpose,
      status: capability.status,
      page: { slug: entry.slug, title: entry.title },
      score,
      driftState: drifts[index].status,
      verifiable: drifts[index].status === "fresh" || drifts[index].status === "stale",
      stale: drifts[index].status === "stale",
      checkoutBehind: drifts[index].behind,
    }))
    // A Checkout-behind hit is Unknown, never Broken: only what was compared
    // and found gone is suppressed.
    .filter((hit) => hit.driftState !== "broken")
    .slice(0, limit);
}
