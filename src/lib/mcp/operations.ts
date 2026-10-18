/**
 * Live-endpoint operations (ADR-0020) — the domain logic behind the MCP tools
 * and resources, kept free of any MCP/transport types so it is unit-testable
 * and so `server.ts` stays a thin protocol adapter.
 *
 * Every operation works against a *resolved target codebase*. Resolution here
 * deliberately bypasses the multi-project registry that `getTargetCwd` consults
 * (the registry tracks the human's GUI selection, which is wrong for a headless
 * agent working inside some repo): an MCP call documents `cwd ?? CODEWIKI_TARGET
 * ?? process.cwd()`, never the desktop app's current project. Its wiki lives at
 * `CODEWIKI_WIKI_DIR` when that absolute path is paired with
 * `CODEWIKI_TARGET`; otherwise it defaults to `<cwd>/.codewiki`.
 */

import {
  checkDriftForPaths,
  type AffectedPage,
  type CheckDriftResult,
} from "@/lib/drift/affected";
import { splitPage } from "@/lib/drift/frontmatter";
import {
  openSourceWindow,
  type SourceWindow,
  type SourceWindowErrorCode,
  type SourceWindowRequest,
} from "@/lib/source/window";
import {
  capabilitySearchHits,
  CAPABILITY_SEARCH_MAX,
  type CapabilityHit,
} from "@/lib/wiki/search/capability-search";
import {
  computeCoverage,
  type CoverageReport,
} from "@/lib/wiki/coverage/coverage";
import { findDuplicates } from "@/lib/wiki/generate/expand";
import { pageRef, type PageRef } from "@/lib/wiki/generate/expand-service";
import { pageBodyHits, type BodyHit } from "@/lib/wiki/search/body-search";
import { systemGit, type GitPort } from "@/lib/git";
import { loadImportGraph } from "@/lib/wiki/code-graph/graph-source";
import {
  codeGraphSummary,
  explainNonNode,
  fileImports,
  normalizeGraphPath,
  type CodeGraphSummary,
  type FileImports,
} from "@/lib/wiki/code-graph/neighborhood";
import { findRelatedHits, type RelatedHit } from "@/lib/wiki/search/find-related";
import { pageFreshness, type PageFreshness } from "@/lib/wiki/freshness/page-freshness";
import { listSlugs, readPage } from "@/lib/wiki/page/read";
import {
  savePage,
  SavePageError,
  type SavePageInput,
  type SavePageOutcome,
} from "@/lib/wiki/page/save-page";
import {
  revalidatePage,
  type RevalidatePageResult,
} from "@/lib/wiki/page/page-refresh";
import type { Frontmatter, PageType } from "@/lib/wiki/page/schema";
import type { McpAuthority } from "@/lib/mcp/authority";
import {
  repairCrossLink,
  type CrossLinkRepairInput,
  type CrossLinkRepairResult,
} from "@/lib/wiki/freshness/crosslink-repair";
import { resolveAgentWikiTarget } from "@/lib/wiki/runtime/target";
import {
  citingPagesFor,
  loadOrBuildRoutingMapReadOnly,
  routingMapPageById,
  slimRoutingMap,
  type SlimRoutingMap,
} from "@/lib/wiki/page/routing-map";

export type { BodyHit, CapabilityHit, RelatedHit };
export { resolveAgentWikiTarget };

export const MCP_QUERY_LIMIT_MAX = 50;
export const MCP_QUERY_OFFSET_MAX = 1_000_000;

/**
 * Per-server policy the read ops honor. `persistCache: false` is what
 * `CODEWIKI_MCP_READONLY` means for a *read* that has a write side effect: the
 * import-graph snapshot is still built with the target's real resolution, it
 * just isn't written under the wiki dir (see `loadImportGraph`'s
 * `wikiDir: null`). Defaults to persisting, so the app adapters are unchanged.
 */
export type OpsPolicy = { persistCache?: boolean };

/** The wiki dir `loadImportGraph` may persist into, or null under read-only. */
function cacheDir(wikiDir: string, policy: OpsPolicy | undefined): string | null {
  return policy?.persistCache === false ? null : wikiDir;
}

function boundedLimit(value: number | undefined, fallback: number): number {
  return Math.max(1, Math.min(MCP_QUERY_LIMIT_MAX, value ?? fallback));
}

/**
 * A caller-facing error the MCP layer should surface as a tool result with
 * `isError: true` (a thing the agent did wrong), rather than a protocol fault.
 */
export class McpUserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpUserError";
  }
}

/**
 * **Capability search** (ADR-0025, read-only): intent-words → reusable code,
 * over the routing map's Capability layer. Broken capabilities are suppressed
 * and stale ones flagged inside `capabilitySearchHits`; this op only resolves
 * the target (both halves — the drift check reads source at `cwd`, the map
 * lives in `wikiDir`).
 */
export async function capabilitySearchOp(
  query: string,
  callCwd?: string,
  opts: { limit?: number } = {},
): Promise<CapabilityHit[]> {
  const { cwd, wikiDir } = await resolveAgentWikiTarget(callCwd);
  return capabilitySearchHits(cwd, wikiDir, query, {
    limit: Math.min(CAPABILITY_SEARCH_MAX, boundedLimit(opts.limit, 8)),
  });
}

/**
 * **Body search** over Page prose (read-only) — the Live endpoint binding of
 * the palette's passage search (ADR-0052). Returns each matching Page's best
 * passage so a caller can quote real prose instead of paraphrasing from
 * titles. The corpus cache behind `pageBodyHits` is shared with the app
 * route, so a chat turn costs a scan, not a reload.
 *
 * Relaxed: an Agent sends a whole question, not a palette keystroke, and the
 * strict every-token rule turned most questions into an empty result that sent
 * the caller back to grep. Partial hits report what they are `missing`.
 */
export async function searchWikiOp(
  query: string,
  callCwd?: string,
  opts: { limit?: number } = {},
): Promise<BodyHit[]> {
  const { wikiDir } = await resolveAgentWikiTarget(callCwd);
  return pageBodyHits(wikiDir, query, {
    limit: boundedLimit(opts.limit, 6),
    relax: true,
  });
}

/** Query→page text search over the routing map (read-only). */
export async function findRelatedOp(
  query: string,
  callCwd?: string,
  opts: { limit?: number } = {},
): Promise<RelatedHit[]> {
  const { wikiDir } = await resolveAgentWikiTarget(callCwd);
  return findRelatedHits(wikiDir, query, { limit: boundedLimit(opts.limit, 8) });
}

export type PageView = {
  slug: string;
  id: string | null;
  title: string;
  type: PageType;
  body: string;
  frontmatter: Frontmatter;
  /** Present when requested: the one freshness verdict, for the reading Agent (ADR-0041). */
  freshness?: PageFreshness;
};

/**
 * Resolve a caller-supplied Page reference — a slug, or the immutable `id` —
 * to a slug and its source. Shared by `get_page` and `revalidate_page`, which
 * had drifted apart: one consulted the map without building it, so a by-id
 * lookup failed outright whenever `index.json` was absent (it is a rebuildable
 * cache, not the source of truth). Both now take the read-only load-or-build,
 * which reconstructs a missing map in memory without writing the wiki dir.
 */
async function resolvePageRef(
  ref: string,
  wikiDir: string,
): Promise<{ slug: string; source: string } | null> {
  const direct = await readPage(ref, wikiDir);
  if (direct) return { slug: ref, source: direct.source };

  // Not a slug — try resolving it as a page id via the map.
  const byId = routingMapPageById(await loadOrBuildRoutingMapReadOnly(wikiDir), ref);
  if (!byId) return null;
  const raw = await readPage(byId.slug, wikiDir);
  return raw ? { slug: byId.slug, source: raw.source } : null;
}

/**
 * Fetch one page by slug, or by immutable id (resolved through the map). Returns
 * null when nothing matches — the caller turns that into an `isError` result.
 */
export async function getPageOp(
  ref: string,
  callCwd?: string,
  opts: { freshness?: boolean; git?: GitPort } = {},
): Promise<PageView | null> {
  const { cwd, wikiDir } = await resolveAgentWikiTarget(callCwd);
  const raw = await resolvePageRef(ref, wikiDir);
  if (!raw) return null;
  const { slug } = raw;
  const split = splitPage(raw.source);
  if (!split) return null;
  const fm = split.frontmatter;
  return {
    slug,
    id: fm.id ?? null,
    title: fm.title,
    type: fm.type,
    body: split.body,
    frontmatter: fm,
    ...(opts.freshness
      ? {
          freshness: await pageFreshness(
            { cwd, wikiDir },
            { key: slug, frontmatter: fm },
            opts.git ? { git: opts.git } : {},
          ),
        }
      : {}),
  };
}

export type GetSourceResult =
  | {
      ok: true;
      window: SourceWindow;
      /** Pages that cite this file, from the routing map's reverse index. */
      citedBy: { slug: string; title: string }[];
    }
  | { ok: false; code: SourceWindowErrorCode; message: string };

/**
 * Open a **Source window** (CONTEXT.md) on the target codebase — the Live
 * endpoint's read of *current* source, the second adapter over
 * `openSourceWindow`. The safety invariants (containment inside `cwd`, the
 * extension allowlist, byte/line caps) live behind that seam and cannot be
 * skipped here; this operation composes only the reverse-index `citedBy`.
 * No Shiki — the window is raw text, per the transport-neutral contract.
 */
export async function getSourceOp(
  req: SourceWindowRequest,
  callCwd?: string,
): Promise<GetSourceResult> {
  const { cwd, wikiDir } = await resolveAgentWikiTarget(callCwd);
  const result = await openSourceWindow(req, { cwd });
  if (!result.ok) return result;
  return {
    ok: true,
    window: result.window,
    citedBy: await citingPagesFor(wikiDir, result.window.path),
  };
}

/**
 * The routing map as the navigation contract, slimmed for the wire (ADR-0013):
 * identity, forest, cited files, and the reuse surface, with the reverse
 * indexes, per-page citation units, and drift hashes dropped — ~77% fewer
 * tokens, no loss of navigation or capability accuracy (see
 * {@link slimRoutingMap}). The committed `index.json` still carries every field
 * for offline drift; this trims only what an agent reads.
 */
export type RoutingMapQueryOptions = {
  limit?: number;
  offset?: number;
  filter?: string;
};

export type PaginatedSlimRoutingMap = SlimRoutingMap & {
  pagination: {
    limit: number;
    offset: number;
    total: number;
    hasMore: boolean;
    nextOffset: number | null;
    filter: string | null;
  };
};

export async function getRoutingMapOp(
  callCwd?: string,
  opts: RoutingMapQueryOptions = {},
): Promise<PaginatedSlimRoutingMap> {
  const { wikiDir } = await resolveAgentWikiTarget(callCwd);
  const projected = slimRoutingMap(await loadOrBuildRoutingMapReadOnly(wikiDir));
  const full: SlimRoutingMap = {
    version: projected.version,
    pages: [...projected.pages].sort(
      (a, b) => a.slug.localeCompare(b.slug) || a.id.localeCompare(b.id),
    ),
  };
  const limit = boundedLimit(opts.limit, MCP_QUERY_LIMIT_MAX);
  const offset = Math.max(
    0,
    Math.min(MCP_QUERY_OFFSET_MAX, Math.floor(opts.offset ?? 0)),
  );
  const filter = opts.filter?.trim().toLowerCase() || null;
  const filtered = filter
    ? full.pages.filter((page) =>
        [page.id, page.slug, page.path, page.title, page.type, page.purpose]
          .join(" ")
          .toLowerCase()
          .includes(filter),
      )
    : full.pages;
  const pages = filtered.slice(offset, offset + limit);
  const hasMore = offset + pages.length < filtered.length;
  return {
    version: full.version,
    pages,
    pagination: {
      limit,
      offset,
      total: filtered.length,
      hasMore,
      nextOffset: hasMore ? offset + pages.length : null,
      filter,
    },
  };
}

/** Page slugs, for resource listing under `codewiki://page/{slug}`. */
export async function listPageSlugs(callCwd?: string): Promise<string[]> {
  const { wikiDir } = await resolveAgentWikiTarget(callCwd);
  return listSlugs(wikiDir);
}

export type { AffectedPage, SavePageInput, SavePageOutcome };

export type DedupResult =
  | {
      duplicate: true;
      page: PageRef;
      score: number;
      matches: { page: PageRef; score: number }[];
    }
  | { duplicate: false; matches: { page: PageRef; score: number }[] };

/**
 * **Dedup check** (ADR-0027, read-only; renamed from "coverage check" by
 * ADR-0029): the dedup-at-source precheck an agent runs *before* authoring, so
 * it doesn't spend the work on a page that will be turned away. Advisory only —
 * the authoritative check re-runs under the write lock inside save_page.
 */
export async function checkDedupOp(
  concept: string,
  callCwd?: string,
  opts: { limit?: number } = {},
): Promise<DedupResult> {
  const { wikiDir } = await resolveAgentWikiTarget(callCwd);
  const map = await loadOrBuildRoutingMapReadOnly(wikiDir);
  const matches = findDuplicates(map, concept, {
    threshold: 0.6,
    limit: boundedLimit(opts.limit, 8),
  }).map((hit) => ({ page: pageRef(hit.entry), score: hit.score }));
  const hit = matches[0];
  return hit
    ? { duplicate: true, page: hit.page, score: hit.score, matches }
    : { duplicate: false, matches };
}

/**
 * **Coverage** (ADR-0029, read-only): the live file-tier accounting — every
 * File-universe file classified unmapped / mapped / documented, with per-Area
 * rollups and the degree-ranked **Gap list**. Computed against current source
 * on every call, never cached or committed; the same
 * {@link computeCoverage} core the `/wiki/coverage` reader route renders, so
 * the two consumers cannot disagree.
 *
 * This composes that core itself rather than calling `buildCoverageReport`,
 * for one reason: both of the report's inputs have a write side effect the
 * on-disk adapter takes unconditionally — the import-graph artifact under the
 * wiki dir, and the persisted routing map — and the Live endpoint has a
 * read-only mode in which asking about coverage must leave the wiki dir
 * byte-identical. Only the adapter differs; the accounting is the same pure
 * function, so the two surfaces still cannot disagree.
 */
export async function coverageOp(
  callCwd?: string,
  policy?: OpsPolicy,
  git: GitPort = systemGit,
): Promise<CoverageReport> {
  const { cwd, wikiDir } = await resolveAgentWikiTarget(callCwd);
  const { nodes, edges } = await loadImportGraph({
    cwd,
    wikiDir: cacheDir(wikiDir, policy),
    git,
  });
  const map = await loadOrBuildRoutingMapReadOnly(wikiDir);
  return computeCoverage({ universe: nodes, edges, map });
}

/**
 * **Import graph** overview (ADR-0053, read-only): the repository's file-level
 * import graph at a glance — load-bearing files and import cycles. The same
 * `loadImportGraph` snapshot Coverage ranks by, so this and the Gap list
 * cannot disagree about which files the repo leans on.
 */
export async function codeGraphOp(
  callCwd?: string,
  opts: { limit?: number } & OpsPolicy = {},
  git: GitPort = systemGit,
): Promise<CodeGraphSummary> {
  const { cwd, wikiDir } = await resolveAgentWikiTarget(callCwd);
  const snapshot = await loadImportGraph({
    cwd,
    wikiDir: cacheDir(wikiDir, opts),
    git,
  });
  return codeGraphSummary(snapshot, { limit: boundedLimit(opts.limit, 10) });
}

/**
 * One file's **Import graph** neighborhood (ADR-0053, read-only): importers,
 * imports, the cycles it sits in, and the pages citing it and each neighbor.
 * A path that is not a graph node is a caller-facing error naming why —
 * policy exclusion or an untracked file — never an empty neighborhood, which
 * would read as "nothing depends on this".
 */
export async function fileImportsOp(
  path: string,
  callCwd?: string,
  opts: { limit?: number } & OpsPolicy = {},
  git: GitPort = systemGit,
): Promise<FileImports> {
  const { cwd, wikiDir } = await resolveAgentWikiTarget(callCwd);
  const snapshot = await loadImportGraph({
    cwd,
    wikiDir: cacheDir(wikiDir, opts),
    git,
  });
  // Read-only: a missing or stale derived index is rebuilt in memory, never
  // written as a side effect of asking about a file.
  const map = await loadOrBuildRoutingMapReadOnly(wikiDir);
  const result = fileImports(snapshot, map, path, {
    limit: boundedLimit(opts.limit, 25),
  });
  if (!result) throw new McpUserError(explainNonNode(normalizeGraphPath(path)));
  return result;
}

/**
 * **Drift check for changed paths** (ADR-0028, read-only): which pages did
 * these edits affect, with per-reference verdicts? Paths default to the source
 * root's git-dirty files; a missing git baseline with no explicit paths is a
 * caller-facing error.
 */
export async function checkDriftOp(
  paths?: string[],
  callCwd?: string,
): Promise<Extract<CheckDriftResult, { ok: true }>> {
  const result = await checkDriftForPaths(
    await resolveAgentWikiTarget(callCwd),
    paths,
  );
  if (!result.ok) throw new McpUserError(result.message);
  return result;
}

/**
 * **Direct authoring** (ADR-0027): validate, stamp, and integrate a page the
 * calling agent authored itself. Environment failures (no git HEAD) become
 * caller-facing McpUserErrors; everything the caller can fix comes back as a
 * branchable `status: "invalid"` inside the outcome.
 *
 * `authority` is the server's, required so no call site can forget it: an
 * Unattended endpoint's update comes back `status: "forbidden"` (ADR-0059).
 */
export async function savePageOp(
  input: SavePageInput,
  callCwd: string | undefined,
  authority: McpAuthority,
): Promise<SavePageOutcome> {
  const { cwd, wikiDir } = await resolveAgentWikiTarget(callCwd);
  try {
    return await savePage(input, { cwd, wikiDir, authority });
  } catch (err) {
    if (err instanceof SavePageError) throw new McpUserError(err.message);
    throw err;
  }
}

/**
 * Repair one dangling CrossLink (COD-173).
 *
 * The same `repairCrossLink` the drift dashboard calls: re-point the link at an
 * existing Page and bind it to that Page's id, or unwrap it to plain text when
 * the target genuinely does not exist. The Live endpoint adds nothing but the
 * **WikiTarget** resolution, so a repair made by an Agent goes through the same
 * Publication gate as one made in the browser (ADR-0047), under the endpoint's
 * own authority (ADR-0059).
 */
export async function repairCrossLinkOp(
  input: CrossLinkRepairInput,
  callCwd: string | undefined,
  authority: McpAuthority,
): Promise<CrossLinkRepairResult> {
  const { cwd, wikiDir } = await resolveAgentWikiTarget(callCwd);
  return repairCrossLink(input, { cwd, wikiDir }, { authority });
}

/**
 * Explicit Revalidation by the direct change-author Agent (ADR-0039). The
 * caller supplies the Page id/slug it just inspected; CodeWiki recaptures
 * evidence without changing prose or generation authorship.
 *
 * Always `direct`: `revalidate_page` is registered only on a direct-authority
 * server, since an Unattended run never Revalidates (ADR-0059).
 */
export async function revalidatePageOp(
  ref: string,
  callCwd?: string,
): Promise<RevalidatePageResult> {
  const { cwd, wikiDir } = await resolveAgentWikiTarget(callCwd);
  const resolved = await resolvePageRef(ref, wikiDir);
  if (!resolved) {
    throw new McpUserError(
      `No Page with slug or id "${ref}" — inspect get_page or the routing map first.`,
    );
  }
  return revalidatePage({
    slug: resolved.slug,
    authority: "direct",
    cwd,
    wikiDir,
  });
}
