import { getCurrentProject } from "@/lib/projects/registry";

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
