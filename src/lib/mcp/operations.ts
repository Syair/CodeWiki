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
  type CapabilityHit,
} from "@/lib/wiki/capability-search";
import {
  buildCoverageReport,
  type CoverageReport,
} from "@/lib/wiki/coverage";
import { findDuplicate } from "@/lib/wiki/expand";
import { pageRef, type PageRef } from "@/lib/wiki/expand-service";
import { findRelatedHits, type RelatedHit } from "@/lib/wiki/find-related";
import { listSlugs, readPage } from "@/lib/wiki/read";
import {
  savePage,
  SavePageError,
  type SavePageInput,
  type SavePageOutcome,
} from "@/lib/wiki/save-page";
import {
  revalidatePage,
  type RevalidatePageResult,
} from "@/lib/wiki/page-refresh";
import type { Frontmatter, PageType } from "@/lib/wiki/schema";
import { resolveAgentWikiTarget } from "@/lib/wiki/target";
import {
  citingPagesFor,
  loadRoutingMap,
  loadOrBuildRoutingMap,
  routingMapPageById,
  slimRoutingMap,
  type SlimRoutingMap,
} from "@/lib/wiki/routing-map";

export type { CapabilityHit, RelatedHit };
export { resolveAgentWikiTarget };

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
): Promise<CapabilityHit[]> {
  const { cwd, wikiDir } = await resolveAgentWikiTarget(callCwd);
  return capabilitySearchHits(cwd, wikiDir, query);
}

/** Query→page text search over the routing map (read-only). */
export async function findRelatedOp(
  query: string,
  callCwd?: string,
): Promise<RelatedHit[]> {
  const { wikiDir } = await resolveAgentWikiTarget(callCwd);
  return findRelatedHits(wikiDir, query);
}

export type PageView = {
  slug: string;
  id: string | null;
  title: string;
  type: PageType;
  body: string;
  frontmatter: Frontmatter;
};

/**
 * Fetch one page by slug, or by immutable id (resolved through the map). Returns
 * null when nothing matches — the caller turns that into an `isError` result.
 */
export async function getPageOp(
  ref: string,
  callCwd?: string,
): Promise<PageView | null> {
  const { wikiDir } = await resolveAgentWikiTarget(callCwd);
  let slug = ref;
  let raw = await readPage(slug, wikiDir);
  if (!raw) {
    // Not a slug — try resolving it as a page id via the map.
    const map = await loadRoutingMap(wikiDir);
    const byId = map ? routingMapPageById(map, ref) : null;
    if (byId) {
      slug = byId.slug;
      raw = await readPage(slug, wikiDir);
    }
  }
  if (!raw) return null;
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
export async function getRoutingMapOp(callCwd?: string): Promise<SlimRoutingMap> {
  const { wikiDir } = await resolveAgentWikiTarget(callCwd);
  return slimRoutingMap(await loadOrBuildRoutingMap(wikiDir));
}

/** Page slugs, for resource listing under `codewiki://page/{slug}`. */
export async function listPageSlugs(callCwd?: string): Promise<string[]> {
  const { wikiDir } = await resolveAgentWikiTarget(callCwd);
  return listSlugs(wikiDir);
}

export type { AffectedPage, SavePageInput, SavePageOutcome };

export type DedupResult =
  | { duplicate: true; page: PageRef; score: number }
  | { duplicate: false };

/**
 * **Dedup check** (ADR-0027, read-only; renamed from "coverage check" by
 * ADR-0029): the dedup-at-source precheck an agent runs *before* authoring, so
 * it doesn't spend the work on a page that will be turned away. Advisory only —
 * the authoritative check re-runs under the write lock inside save_page.
 */
export async function checkDedupOp(
  concept: string,
  callCwd?: string,
): Promise<DedupResult> {
  const { wikiDir } = await resolveAgentWikiTarget(callCwd);
  const map = await loadOrBuildRoutingMap(wikiDir);
  const hit = findDuplicate(map, concept);
  return hit
    ? { duplicate: true, page: pageRef(hit.entry), score: hit.score }
    : { duplicate: false };
}

/**
 * **Coverage** (ADR-0029, read-only): the live file-tier accounting — every
 * File-universe file classified unmapped / mapped / documented, with per-Area
 * rollups and the degree-ranked **Gap list**. Computed against current source
 * on every call, never cached or committed; the same
 * {@link buildCoverageReport} core the `/wiki/coverage` reader route renders,
 * so the two consumers cannot disagree.
 */
export async function coverageOp(callCwd?: string): Promise<CoverageReport> {
  const target = await resolveAgentWikiTarget(callCwd);
  return buildCoverageReport(target);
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
  const { cwd, wikiDir } = await resolveAgentWikiTarget(callCwd);
  const result = await checkDriftForPaths(cwd, wikiDir, paths);
  if (!result.ok) throw new McpUserError(result.message);
  return result;
}

/**
 * **Direct authoring** (ADR-0027): validate, stamp, and integrate a page the
 * calling agent authored itself. Environment failures (no git HEAD) become
 * caller-facing McpUserErrors; everything the caller can fix comes back as a
 * branchable `status: "invalid"` inside the outcome.
 */
export async function savePageOp(
  input: SavePageInput,
  callCwd?: string,
): Promise<SavePageOutcome> {
  const { cwd, wikiDir } = await resolveAgentWikiTarget(callCwd);
  try {
    return await savePage(input, { cwd, wikiDir });
  } catch (err) {
    if (err instanceof SavePageError) throw new McpUserError(err.message);
    throw err;
  }
}

/**
 * Explicit Revalidation by the direct change-author Agent (ADR-0039). The
 * caller supplies the Page id/slug it just inspected; CodeWiki recaptures
 * evidence without changing prose or generation authorship.
 */
export async function revalidatePageOp(
  ref: string,
  callCwd?: string,
): Promise<RevalidatePageResult> {
  const { cwd, wikiDir } = await resolveAgentWikiTarget(callCwd);
  let slug = ref;
  if (!(await readPage(slug, wikiDir))) {
    const map = await loadOrBuildRoutingMap(wikiDir);
    const page = routingMapPageById(map, ref);
    if (!page) {
      throw new McpUserError(
        `No Page with slug or id "${ref}" — inspect get_page or the routing map first.`,
      );
    }
    slug = page.slug;
  }
  return revalidatePage({
    slug,
    authority: "direct",
    cwd,
    wikiDir,
  });
}
