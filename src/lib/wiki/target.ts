import { join } from "node:path";
import {
  effectiveWikiDir,
  getCurrentProject,
  getProjectByPath,
} from "@/lib/projects/registry";
import { WIKI_DIR } from "@/lib/wiki/layout";

/**
 * Resolve the target codebase the running CodeWiki process is currently
 * documenting. ADR-0009: one process serves multiple projects via the
 * top-bar switcher; the registry at `~/.codewiki/config.json` holds the
 * current selection.
 *
 * Fallback chain on first ever access:
 *   1. registry.currentPath  (the user's most-recent switcher choice)
 *   2. CODEWIKI_TARGET env   (set by the future `npx codewiki [path]` shim)
 *   3. process.cwd()         (developer mode: CodeWiki documenting itself)
 *
 * The registry loader (loadRegistry) auto-bootstraps from (2)/(3) the first
 * time, so this function never returns a path the registry doesn't know.
 */
export async function getTargetCwd(): Promise<string> {
  const current = await getCurrentProject();
  if (current) return current.path;
  // The registry bootstrap should have populated currentPath, but if it
  // somehow didn't (e.g., the fallback path didn't exist), keep working.
  return process.env.CODEWIKI_TARGET ?? process.cwd();
}

/**
 * A resolved **WikiTarget** (COD-44): the source root the running process is
 * documenting (`cwd`) paired with the directory its wiki is written to and read
 * from (`wikiDir`). "Which codebase, which wiki dir" is one decision; this is
 * its single shape, resolved once per request/render boundary and threaded into
 * the wiki layer as explicit values rather than re-derived in leaf code.
 *
 * Two sibling adapters resolve it: {@link resolveAppWikiTarget} (the registry-
 * aware GUI path, here) and `resolveAgentWikiTarget` (the env-aware, in-repo MCP
 * path, in `@/lib/mcp/operations`). The two diverge by design — see ADR-0020/0023.
 */
export type WikiTarget = { cwd: string; wikiDir: string };

/**
 * The **app** adapter (GUI / HTTP routes): resolve `{ cwd, wikiDir }` for the
 * desktop app's current project, honouring a project's `outputPath` override
 * (ADR-0023). `opts.cwd` overrides the registry's current selection (the 5
 * routes that accept a `body.cwd` pass it here).
 *
 * `wikiDir` comes from the registry; an unregistered `cwd` (e.g. a dev-mode
 * in-repo path or a `cwd` override that isn't a known project) falls back to the
 * in-repo `.codewiki/`. No existence validation — the GUI tolerates a not-yet-
 * generated wiki. (The MCP adapter validates instead; that asymmetry is
 * deliberate.)
 */
export async function resolveAppWikiTarget(
  opts: { cwd?: string } = {},
): Promise<WikiTarget> {
  const cwd = opts.cwd ?? (await getTargetCwd());
  const project = await getProjectByPath(cwd);
  const wikiDir = project ? effectiveWikiDir(project) : join(cwd, WIKI_DIR);
  return { cwd, wikiDir };
}
