import { access } from "node:fs/promises";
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
 * Two sibling adapters resolve it, co-located here: {@link resolveAppWikiTarget}
 * (the registry-aware GUI path) and {@link resolveAgentWikiTarget} (the env-aware,
 * in-repo Live-endpoint path). The two diverge by design — see ADR-0020/0023.
 */
export type WikiTarget = { cwd: string; wikiDir: string };

/**
 * The target names a codebase whose wiki has not been generated (no `wikiDir` on
 * disk). A *domain* condition, not a transport fault: the caller decides how to
 * surface it — the Live endpoint renders it as an agent-facing error result
 * (`mcp/server.ts`), the way it treats an `McpUserError`.
 */
export class WikiNotGeneratedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WikiNotGeneratedError";
  }
}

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

/**
 * The **agent** adapter (COD-44): resolve + validate a {@link WikiTarget} for a
 * headless caller (the Live endpoint). `cwd = callCwd ?? CODEWIKI_TARGET ??
 * process.cwd()`. The multi-project registry is intentionally bypassed — it
 * tracks the human's GUI selection, the wrong thing for an agent working inside
 * some repo — so `wikiDir` is always the in-repo `<cwd>/.codewiki` (ADR-0020/0023).
 * Unlike the app adapter, this *validates* the wiki exists and throws
 * {@link WikiNotGeneratedError} if not. Its sibling tolerates a not-yet-generated
 * wiki; that asymmetry is deliberate.
 */
export async function resolveAgentWikiTarget(
  callCwd?: string,
): Promise<WikiTarget> {
  const cwd = callCwd ?? process.env.CODEWIKI_TARGET ?? process.cwd();
  const wikiDir = join(cwd, WIKI_DIR);
  try {
    await access(wikiDir);
  } catch {
    throw new WikiNotGeneratedError(
      `Not a CodeWiki project: no ${WIKI_DIR}/ directory at ${cwd}. ` +
        `Point CODEWIKI_TARGET at a codebase whose wiki has been generated.`,
    );
  }
  return { cwd, wikiDir };
}
