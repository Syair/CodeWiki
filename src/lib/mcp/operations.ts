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
import { findRelated } from "@/lib/wiki/expand";
import { listSlugs, readPage, WIKI_DIR } from "@/lib/wiki/read";
import type { Frontmatter, PageType } from "@/lib/wiki/schema";
import {
  loadRoutingMap,
  writeRoutingMap,
  type RoutingMap,
} from "@/lib/wiki/routing-map";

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

/** Resolve + validate the target codebase. Registry is intentionally bypassed. */
export async function resolveTarget(callCwd?: string): Promise<string> {
  const cwd = callCwd ?? process.env.CODEWIKI_TARGET ?? process.cwd();
  try {
    await access(join(cwd, WIKI_DIR));
  } catch {
    throw new McpUserError(
      `Not a CodeWiki project: no ${WIKI_DIR}/ directory at ${cwd}. ` +
        `Point CODEWIKI_TARGET at a codebase whose wiki has been generated.`,
    );
  }
  return cwd;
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

export type RelatedHit = {
  id: string;
  slug: string;
  title: string;
  url: string;
  score: number;
};

/** Query→page text search over the routing map (read-only). */
export async function findRelatedOp(
  cwd: string,
  query: string,
): Promise<RelatedHit[]> {
  // MCP keeps the in-repo wiki contract (ADR-0020/0023): registry redirects
  // are a GUI concern, so the agent endpoint always reads `<cwd>/.codewiki`.
  const wikiDir = join(cwd, WIKI_DIR);
  const map = (await loadRoutingMap(wikiDir)) ?? (await writeRoutingMap(wikiDir));
  return findRelated(map, query, { limit: 8 }).map(({ entry, score }) => ({
    id: entry.id,
    slug: entry.slug,
    title: entry.title,
    url: `/wiki/${entry.slug}`,
    score,
  }));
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
  cwd: string,
  ref: string,
): Promise<PageView | null> {
  const wikiDir = join(cwd, WIKI_DIR);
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

/** The whole routing map (the offline navigation contract). */
export async function getRoutingMapOp(cwd: string): Promise<RoutingMap> {
  const wikiDir = join(cwd, WIKI_DIR);
  return (await loadRoutingMap(wikiDir)) ?? (await writeRoutingMap(wikiDir));
}

/** Page slugs, for resource listing under `codewiki://page/{slug}`. */
export async function listPageSlugs(cwd: string): Promise<string[]> {
  return listSlugs(join(cwd, WIKI_DIR));
}
