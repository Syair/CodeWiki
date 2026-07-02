/**
 * Live-endpoint operations (ADR-0020) — the domain logic behind the MCP tools
 * and resources, kept free of any MCP/transport types so it is unit-testable
 * and so `server.ts` stays a thin protocol adapter.
 *
 * Every operation works against a *resolved target codebase*. Resolution here
 * deliberately bypasses the multi-project registry that `getTargetCwd` consults
 * (the registry tracks the human's GUI selection, which is wrong for a headless
 * agent working inside some repo): an MCP call documents `cwd ?? CODEWIKI_TARGET
 * ?? process.cwd()`, never the desktop app's current project.
 */

import { access } from "node:fs/promises";
import { join } from "node:path";
import { detectAgents, type AgentStatus } from "@/lib/agents";
import { splitPage } from "@/lib/drift/frontmatter";
import {
  openSourceWindow,
  type SourceWindow,
  type SourceWindowErrorCode,
  type SourceWindowRequest,
} from "@/lib/source/window";
import { findRelatedHits, type RelatedHit } from "@/lib/wiki/find-related";
import { WIKI_DIR } from "@/lib/wiki/layout";
import { listSlugs, readPage } from "@/lib/wiki/read";
import type { Frontmatter, PageType } from "@/lib/wiki/schema";
import type { WikiTarget } from "@/lib/wiki/target";
import {
  citingPages,
  loadRoutingMap,
  loadOrBuildRoutingMap,
  type RoutingMap,
} from "@/lib/wiki/routing-map";

export type { RelatedHit };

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
 * The **agent** adapter (COD-44): resolve + validate a {@link WikiTarget} for an
 * MCP call. `cwd = callCwd ?? CODEWIKI_TARGET ?? process.cwd()`. The multi-project
 * registry is intentionally bypassed — it tracks the human's GUI selection, the
 * wrong thing for a headless agent working inside some repo — so `wikiDir` is
 * always the in-repo `<cwd>/.codewiki` (ADR-0020/0023). Unlike the app adapter,
 * this *validates* the wiki exists and throws {@link McpUserError} if not.
 */
export async function resolveAgentWikiTarget(
  callCwd?: string,
): Promise<WikiTarget> {
  const cwd = callCwd ?? process.env.CODEWIKI_TARGET ?? process.cwd();
  const wikiDir = join(cwd, WIKI_DIR);
  try {
    await access(wikiDir);
  } catch {
    throw new McpUserError(
      `Not a CodeWiki project: no ${WIKI_DIR}/ directory at ${cwd}. ` +
        `Point CODEWIKI_TARGET at a codebase whose wiki has been generated.`,
    );
  }
  return { cwd, wikiDir };
}

function availableIds(agents: AgentStatus[]): string {
  const ids = agents.filter((a) => a.available).map((a) => a.id);
  return ids.length ? ids.join(", ") : "none";
}

/**
 * Resolve the generation Agent for `expand`. `CODEWIKI_AGENT` is required (the
 * live endpoint has no GUI session to have picked one) and must name a binary
 * on PATH; otherwise a clear, caller-facing error.
 */
export function resolveAgent(): AgentStatus {
  const want = process.env.CODEWIKI_AGENT;
  const agents = detectAgents();
  if (!want) {
    throw new McpUserError(
      `CODEWIKI_AGENT is required to expand. Set it in the MCP config to one ` +
        `of the available agents: ${availableIds(agents)}.`,
    );
  }
  const agent = agents.find((a) => a.id === want);
  if (!agent || !agent.available) {
    throw new McpUserError(
      `CODEWIKI_AGENT="${want}" is not available on PATH. Available: ${availableIds(agents)}.`,
    );
  }
  return agent;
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
    const byId = map?.pages.find((p) => p.id === ref);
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
  const map = await loadOrBuildRoutingMap(wikiDir);
  return {
    ok: true,
    window: result.window,
    citedBy: citingPages(map, result.window.path),
  };
}

/** The whole routing map (the offline navigation contract). */
export async function getRoutingMapOp(callCwd?: string): Promise<RoutingMap> {
  const { wikiDir } = await resolveAgentWikiTarget(callCwd);
  return loadOrBuildRoutingMap(wikiDir);
}

/** Page slugs, for resource listing under `codewiki://page/{slug}`. */
export async function listPageSlugs(callCwd?: string): Promise<string[]> {
  const { wikiDir } = await resolveAgentWikiTarget(callCwd);
  return listSlugs(wikiDir);
}
