/**
 * The Live-endpoint operations, transport-neutral: the one
 * operation set every binding calls, whether the stdio MCP server,
 * Ask's in-process API executor, an app route or the CLI.
 *
 * Every operation takes a **WikiTarget** its caller already resolved, so the
 * binding decides how (the agent adapter for the Live endpoint, a request's
 * project for the app) and the operation never re-derives it. A refusal the
 * caller can act on is an {@link OperationError} with its outcome class; a
 * result the caller branches on is returned, never thrown.
 */

import { LABEL_SHA_LENGTH } from "@/lib/wiki/placement/placement-summary";
import {
  checkDriftForPaths,
  type CheckDriftResult,
} from "@/lib/wiki/freshness/affected";
import { resolveRevision } from "@/lib/wiki/freshness/impact-io";
import { splitPage } from "@/lib/wiki/page/frontmatter";
import { systemGit, type GitPort } from "@/lib/git";
import { OperationError } from "@/lib/outcome";
import {
  openSourceWindow,
  type SourceWindow,
  type SourceWindowErrorCode,
  type SourceWindowRequest,
} from "@/lib/source/window";
import { pageBodyHits, type BodyHit } from "@/lib/wiki/search/body-search";
import { capabilitySearchHits, CAPABILITY_SEARCH_MAX, type CapabilityHit } from "@/lib/wiki/search/capability-search";
import type { CallerAuthority } from "@/lib/wiki/publication/caller-authority";
import { loadImportGraph } from "@/lib/wiki/code-graph/graph-source";
import {
  codeGraphSummary,
  explainNonNode,
  fileImports,
  normalizeGraphPath,
  type CodeGraphSummary,
  type FileImports,
} from "@/lib/wiki/code-graph/neighborhood";
import { buildCoverageReport, type CoverageReport } from "@/lib/wiki/coverage/coverage";
import {
  repairCrossLink,
  type CrossLinkRepairInput,
  type CrossLinkRepairResult,
} from "@/lib/wiki/refresh/crosslink-repair";
import { findDuplicates } from "@/lib/wiki/search/expand";
import { findRelatedHits, type RelatedHit } from "@/lib/wiki/search/find-related";
import type { MissingEvidenceConfirmation } from "@/lib/wiki/placement/checkout-refusal";
import { revalidatePage, type RevalidatePageResult } from "@/lib/wiki/refresh/page-refresh";
import type { PageReview } from "@/lib/wiki/refresh/refresh-evidence";
import { pageFreshness, type PageFreshness } from "@/lib/wiki/freshness/page-freshness";
import { listSlugs, readPage } from "@/lib/wiki/store/read";
import {
  citingPagesFor,
  loadOrBuildRoutingMapReadOnly,
  routingMapPageById,
  slimRoutingMap,
  type RoutingMapEntry,
  type SlimRoutingMap,
} from "@/lib/wiki/store/routing-map";
import { canonicalPageUrl } from "@/lib/wiki/page/page-url";
import { savePage, type SavePageInput, type SavePageOutcome } from "@/lib/wiki/generation/save-page";
import type { Frontmatter, PageType } from "@/lib/wiki/page/schema";
import type { WikiTarget } from "@/lib/wiki/store/target";

import type { PageRef } from "./wire-schemas";

function pageRef(entry: RoutingMapEntry): PageRef {
  return { id: entry.id, slug: entry.slug, title: entry.title, url: canonicalPageUrl(entry) };
}

/**
 * The bounds every query takes, whichever door it came through: a tool's
 * input schema, the routing-map resource's query string, and the operation's
 * own clamp all read these.
 */
export const QUERY_BOUNDS = {
  limit: 50,
  offset: 1_000_000,
  filter: 200,
} as const;

/**
 * Per-binding policy the read ops honor. `persistCache: false` is what
 * `CODEWIKI_MCP_READONLY` means for a *read* that has a write side effect: the
 * import-graph snapshot is still built with the target's real resolution, it
 * just isn't written under the wiki dir (see `loadImportGraph`'s
 * `wikiDir: null`). Defaults to persisting.
 */
export type OpsPolicy = { persistCache?: boolean };

/** The wiki dir `loadImportGraph` may persist into, or null under read-only. */
function cacheDir(wikiDir: string, policy: OpsPolicy | undefined): string | null {
  return policy?.persistCache === false ? null : wikiDir;
}

function boundedLimit(value: number | undefined, fallback: number): number {
  return Math.max(1, Math.min(QUERY_BOUNDS.limit, value ?? fallback));
}

/**
 * **Capability search** (read-only): intent-words → reusable code,
 * over the routing map's Capability layer. Broken capabilities are suppressed
 * and stale ones flagged inside `capabilitySearchHits`; both halves of the
 * target are read (the drift check reads source at `cwd`, the map lives in
 * `wikiDir`).
 */
export async function capabilitySearchOp(
  target: WikiTarget,
  query: string,
  opts: { limit?: number } = {},
): Promise<CapabilityHit[]> {
  return capabilitySearchHits(target.cwd, target.wikiDir, query, {
    limit: Math.min(CAPABILITY_SEARCH_MAX, boundedLimit(opts.limit, 8)),
  });
}

/**
 * **Body search** over Page prose (read-only), the binding of the palette's
 * passage search. Returns each matching Page's best passage so a
 * caller can quote real prose instead of paraphrasing from titles.
 *
 * Relaxed: an Agent sends a whole question, not a palette keystroke, and the
 * strict every-token rule turned most questions into an empty result that sent
 * the caller back to grep. Partial hits report what they are `missing`.
 */
export async function searchWikiOp(
  target: WikiTarget,
  query: string,
  opts: { limit?: number } = {},
): Promise<BodyHit[]> {
  return pageBodyHits(target.wikiDir, query, {
    limit: boundedLimit(opts.limit, 6),
    relax: true,
  });
}

/** Query→page text search over the routing map (read-only). */
export async function findRelatedOp(
  target: WikiTarget,
  query: string,
  opts: { limit?: number } = {},
): Promise<RelatedHit[]> {
  return findRelatedHits(target.wikiDir, query, { limit: boundedLimit(opts.limit, 8) });
}

type PageView = {
  slug: string;
  id: string | null;
  title: string;
  type: PageType;
  purpose: string;
  body: string;
  frontmatter: Frontmatter;
  /** Present when requested: the one freshness verdict, for the reading Agent. */
  freshness?: PageFreshness;
};

/**
 * Resolve a caller-supplied Page reference — a slug, or the immutable `id` —
 * to a slug and its source. A by-id lookup takes the read-only load-or-build,
 * which reconstructs a missing map in memory without writing the wiki dir:
 * `index.json` is a rebuildable cache, not the source of truth, so its
 * absence must not make a Page unreachable by id.
 */
async function resolvePageRef(
  wikiDir: string,
  ref: string,
): Promise<{ slug: string; source: string } | null> {
  const direct = await readPage(ref, wikiDir);
  if (direct) return { slug: ref, source: direct.source };

  const byId = routingMapPageById(await loadOrBuildRoutingMapReadOnly(wikiDir), ref);
  if (!byId) return null;
  const raw = await readPage(byId.slug, wikiDir);
  return raw ? { slug: byId.slug, source: raw.source } : null;
}

/**
 * Fetch one page by slug, or by immutable id. Null when nothing matches, so
 * each binding words the miss for its caller.
 */
export async function getPageOp(
  target: WikiTarget,
  ref: string,
  opts: { freshness?: boolean; git?: GitPort } = {},
): Promise<PageView | null> {
  const raw = await resolvePageRef(target.wikiDir, ref);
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
    purpose: fm.purpose ?? "",
    body: split.body,
    frontmatter: fm,
    ...(opts.freshness
      ? {
          freshness: await pageFreshness(
            target,
            { key: slug, frontmatter: fm },
            opts.git ? { git: opts.git } : {},
          ),
        }
      : {}),
  };
}

type GetSourceResult =
  | {
      ok: true;
      window: SourceWindow;
      /** Pages that cite this file, from the routing map's reverse index. */
      citedBy: { id: string; slug: string; title: string }[];
    }
  | { ok: false; code: SourceWindowErrorCode; message: string };

/**
 * Open a **Source window** (CONTEXT.md) on the target codebase — the read of
 * *current* source, the one composition over `openSourceWindow` every
 * binding reads it by (the Live endpoint, `/api/source`). The safety
 * invariants (containment inside `cwd`, the extension allowlist, byte/line
 * caps) live behind that seam and cannot be skipped here; this operation
 * composes only the reverse-index `citedBy`, leaving out `excludeSlug` (the
 * Page the reader opened the window from). No Shiki — the window is raw
 * text, per the transport-neutral contract.
 */
export async function getSourceOp(
  target: WikiTarget,
  req: SourceWindowRequest,
  opts: { excludeSlug?: string | null } = {},
): Promise<GetSourceResult> {
  const result = await openSourceWindow(req, { cwd: target.cwd });
  if (!result.ok) return result;
  return {
    ok: true,
    window: result.window,
    citedBy: await citingPagesFor(target.wikiDir, result.window.path, opts.excludeSlug ?? null),
  };
}

/**
 * The routing map as the navigation contract, slimmed for the wire:
 * identity, forest, cited files, and the reuse surface, with the reverse
 * indexes, per-page citation units, and drift hashes dropped (see
 * {@link slimRoutingMap}). The committed `index.json` still carries every field
 * for offline drift; this trims only what an agent reads.
 */
type RoutingMapQueryOptions = {
  limit?: number;
  offset?: number;
  filter?: string;
};

type PaginatedSlimRoutingMap = SlimRoutingMap & {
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
  target: WikiTarget,
  opts: RoutingMapQueryOptions = {},
): Promise<PaginatedSlimRoutingMap> {
  const projected = slimRoutingMap(await loadOrBuildRoutingMapReadOnly(target.wikiDir));
  const full: SlimRoutingMap = {
    version: projected.version,
    pages: [...projected.pages].sort(
      (a, b) => a.slug.localeCompare(b.slug) || a.id.localeCompare(b.id),
    ),
  };
  const limit = boundedLimit(opts.limit, QUERY_BOUNDS.limit);
  const offset = Math.max(0, Math.min(QUERY_BOUNDS.offset, Math.floor(opts.offset ?? 0)));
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
export async function listPageSlugs(target: WikiTarget): Promise<string[]> {
  return listSlugs(target.wikiDir);
}

type DedupResult =
  | {
      duplicate: true;
      page: PageRef;
      score: number;
      matches: { page: PageRef; score: number }[];
    }
  | { duplicate: false; matches: { page: PageRef; score: number }[] };

/**
 * **Dedup check** (read-only; renamed from "coverage check"): the
 * dedup-at-source precheck an agent runs *before* authoring, so
 * it doesn't spend the work on a page that will be turned away. Advisory only —
 * the authoritative check re-runs under the write lock inside save_page.
 */
export async function checkDedupOp(
  target: WikiTarget,
  concept: string,
  opts: { limit?: number } = {},
): Promise<DedupResult> {
  const map = await loadOrBuildRoutingMapReadOnly(target.wikiDir);
  // The default threshold, the one save_page's authoritative check applies.
  const matches = findDuplicates(map, concept, { limit: boundedLimit(opts.limit, 8) }).map((hit) => ({ page: pageRef(hit.entry), score: hit.score }));
  const hit = matches[0];
  return hit
    ? { duplicate: true, page: hit.page, score: hit.score, matches }
    : { duplicate: false, matches };
}

/**
 * **Coverage** (read-only): the live file-tier accounting — every
 * File-universe file classified unmapped / mapped / documented, with per-Area
 * rollups and the degree-ranked **Gap list**. The same {@link computeCoverage}
 * core the `/wiki/coverage` reader route renders, through the same adapter, so
 * the two consumers cannot disagree. A read never rewrites the Routing map,
 * and under the read-only mode the import graph keeps no cache either, so
 * asking about coverage leaves the wiki dir byte-identical.
 */
export async function coverageOp(
  target: WikiTarget,
  policy?: OpsPolicy,
  git: GitPort = systemGit,
): Promise<CoverageReport> {
  return buildCoverageReport(target, {
    git,
    persist: false,
    graphCacheDir: cacheDir(target.wikiDir, policy),
  });
}

/**
 * **Import graph** overview (read-only): the repository's file-level
 * import graph at a glance — load-bearing files and import cycles. The same
 * `loadImportGraph` snapshot Coverage ranks by, so this and the Gap list
 * cannot disagree about which files the repo leans on.
 */
export async function codeGraphOp(
  target: WikiTarget,
  opts: { limit?: number } & OpsPolicy = {},
  git: GitPort = systemGit,
): Promise<CodeGraphSummary> {
  const snapshot = await loadImportGraph({
    cwd: target.cwd,
    wikiDir: cacheDir(target.wikiDir, opts),
    git,
  });
  return codeGraphSummary(snapshot, { limit: boundedLimit(opts.limit, 10) });
}

/**
 * One file's **Import graph** neighborhood (read-only): importers,
 * imports, the cycles it sits in, and the pages citing it and each neighbor.
 * A path that is not a graph node is a `not-found` refusal naming why —
 * policy exclusion or an untracked file — never an empty neighborhood, which
 * would read as "nothing depends on this".
 */
export async function fileImportsOp(
  target: WikiTarget,
  path: string,
  opts: { limit?: number } & OpsPolicy = {},
  git: GitPort = systemGit,
): Promise<FileImports> {
  const snapshot = await loadImportGraph({
    cwd: target.cwd,
    wikiDir: cacheDir(target.wikiDir, opts),
    git,
  });
  // Read-only: a missing or stale derived index is rebuilt in memory, never
  // written as a side effect of asking about a file.
  const map = await loadOrBuildRoutingMapReadOnly(target.wikiDir);
  const result = fileImports(snapshot, map, path, {
    limit: boundedLimit(opts.limit, 25),
  });
  if (!result) throw new OperationError("not-found", explainNonNode(normalizeGraphPath(path)));
  return result;
}

/**
 * **Drift check for changed paths** (read-only): which pages did
 * these edits affect, with per-reference verdicts? Paths default to the source
 * root's git-dirty files; a missing baseline with no explicit paths is a
 * `conflict` refusal.
 */
export async function checkDriftOp(
  target: WikiTarget,
  paths?: string[],
): Promise<Extract<CheckDriftResult, { ok: true }>> {
  const result = await checkDriftForPaths(target, paths);
  if (!result.ok) throw new OperationError("conflict", result.message);
  return result;
}

/**
 * **Direct authoring**: validate, stamp, and integrate a page the
 * calling agent authored itself. What keeps the save from being judged (no
 * HEAD) is a thrown `SavePageError`; everything the caller can fix comes back
 * as a branchable `status: "invalid"` inside the outcome.
 *
 * `authority` is required so no call site can forget it: an Unattended
 * caller's update comes back `status: "forbidden"`.
 */
export async function savePageOp(
  target: WikiTarget,
  input: SavePageInput,
  authority: CallerAuthority,
): Promise<SavePageOutcome> {
  return savePage(input, { cwd: target.cwd, wikiDir: target.wikiDir, authority });
}

/**
 * Repair one dangling CrossLink (COD-173): re-point the link at an existing
 * Page and bind it to that Page's id, or unwrap it to plain text when the
 * target genuinely does not exist. Every binding goes through the same
 * Publication gate, under its caller's authority.
 */
export async function repairCrossLinkOp(
  target: WikiTarget,
  input: CrossLinkRepairInput,
  authority: CallerAuthority,
): Promise<CrossLinkRepairResult> {
  return repairCrossLink(input, { cwd: target.cwd, wikiDir: target.wikiDir }, { authority });
}

/**
 * Explicit Revalidation of a Page named by slug or immutable id:
 * CodeWiki recaptures evidence without changing prose or generation
 * authorship. A reference that names no Page comes back `not-found`, like a
 * slug `revalidatePage` cannot read.
 */
export async function revalidatePageOp(
  target: WikiTarget,
  ref: string,
  opts: {
    authority: CallerAuthority;
    review?: PageReview;
    confirmation?: MissingEvidenceConfirmation;
    git?: GitPort;
  },
): Promise<RevalidatePageResult> {
  // The reader supplies the exact slug it opened. Resolving a now-missing
  // slug as another Page's id would silently change the subject of review.
  if (opts.review) return revalidatePage({ ...target, ...opts, slug: ref });
  const resolved = await resolvePageRef(target.wikiDir, ref);
  if (!resolved) return { status: "not-found", slug: ref };
  return revalidatePage({
    slug: resolved.slug,
    authority: opts.authority,
    cwd: target.cwd,
    wikiDir: target.wikiDir,
    ...(opts.git ? { git: opts.git } : {}),
    ...(opts.confirmation ? { confirmation: opts.confirmation } : {}),
  });
}

/**
 * The revision range "the commits since `revision`" names, as Impact plans
 * it: `before` is where `revision` and HEAD diverge, `after` is HEAD.
 * `since` records what was asked and whether it was HEAD's own ancestor, since
 * the range alone does not say.
 */
export type SinceRange = {
  before: string;
  after: string;
  since: { revision: string; commit: string; ancestor: boolean };
};

/**
 * Resolve "the commits since `revision`" to the range Impact plans over
 * (read-only), the reading `codewiki sweep --since` scopes its sweep with.
 *
 * Those commits are the ones `git log <rev>..HEAD` lists. A tree diff from
 * `revision` itself would also count, reversed, every change it made after it
 * diverged from HEAD (`--since origin/main` on a branch main has moved past),
 * and widen the scope with Pages this branch never touched. So the range runs
 * from the merge base, as `git diff <rev>...HEAD`.
 *
 * Refusals: `bad-request` for a revision that names no commit (or one git
 * could not resolve), shares no history with HEAD, or has several merge bases;
 * `conflict` when git could not find the merge base at all.
 */
export async function sinceRangeOp(
  target: WikiTarget,
  revision: string,
  git: GitPort = systemGit,
): Promise<SinceRange> {
  let commit: string;
  let head: string;
  try {
    [commit, head] = await Promise.all([
      resolveRevision(target.cwd, revision, git),
      resolveRevision(target.cwd, "HEAD", git),
    ]);
  } catch (err) {
    throw new OperationError("bad-request", err instanceof Error ? err.message : String(err));
  }
  const bases = await git.mergeBases(target.cwd, commit, head);
  if (!bases.ok) {
    throw new OperationError(
      "conflict",
      `git could not find where ${revision} and HEAD diverge (${bases.cause})`,
    );
  }
  const [base, ...others] = bases.value;
  if (base === undefined) {
    throw new OperationError(
      "bad-request",
      `${revision} shares no history with HEAD in this clone (a shallow clone may need more history fetched)`,
    );
  }
  if (others.length > 0) {
    throw new OperationError(
      "bad-request",
      `${revision} and HEAD have ${bases.value.length} merge bases ` +
        `(${bases.value.map((sha) => sha.slice(0, LABEL_SHA_LENGTH)).join(", ")}); name one of them instead`,
    );
  }
  return { before: base, after: head, since: { revision, commit, ancestor: base === commit } };
}
