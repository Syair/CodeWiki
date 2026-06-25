import { join } from "node:path";
import {
  effectiveWikiDir,
  getCurrentProject,
  getProjectByPath,
} from "@/lib/projects/registry";
import { WIKI_DIR } from "@/lib/wiki/read";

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
 * Resolve the *wiki output directory* for a source root (ADR-0023). This is the
 * companion to {@link getTargetCwd}: that returns the source root (for git,
 * file-tracing, catch-up); this returns where the wiki is written/read, which
 * may be redirected away from the repo via a project's `outputPath`.
 *
 * Resolve this once at each request/render boundary and thread the result into
 * the wiki-layer functions as an explicit `wikiDir`, rather than re-deriving it
 * deep in leaf code. Falls back to the in-repo `.codewiki/` for an
 * unregistered source root (e.g. a `cwd` override that isn't a known project).
 */
export async function getWikiDir(sourceCwd: string): Promise<string> {
  const project = await getProjectByPath(sourceCwd);
  return project ? effectiveWikiDir(project) : join(sourceCwd, WIKI_DIR);
}
