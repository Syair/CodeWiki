import { stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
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
 * (the registry-aware GUI path) and {@link resolveAgentWikiTarget} (the
 * environment-aware Live-endpoint path). The two diverge by design — see
 * ADR-0020/0023.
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
 * The **agent** adapter (COD-44/COD-104): resolve + validate a
 * {@link WikiTarget} for a headless caller (the Live endpoint). The
 * multi-project registry is intentionally bypassed — it tracks the human's GUI
 * selection, the wrong thing for an agent working inside some repo.
 *
 * By default, `cwd = callCwd ?? CODEWIKI_TARGET ?? process.cwd()` and
 * `wikiDir = join(cwd, WIKI_DIR)`. An out-of-repo wiki is configured by the
 * absolute pair `CODEWIKI_TARGET` + `CODEWIKI_WIKI_DIR`. The pair is
 * process-scoped: once configured, a differing per-call `cwd` is rejected
 * instead of combining one project's source root with another project's wiki.
 *
 * Unlike the app adapter, this validates the wiki directory exists and throws
 * {@link WikiNotGeneratedError} if not. Its sibling tolerates a not-yet-
 * generated wiki; that asymmetry is deliberate.
 */
export async function resolveAgentWikiTarget(
  callCwd?: string,
): Promise<WikiTarget> {
  const configuredCwd = process.env.CODEWIKI_TARGET;
  const configuredWikiDir = process.env.CODEWIKI_WIKI_DIR;

  let cwd: string;
  let wikiDir: string;
  let cwdSource: "call cwd" | "CODEWIKI_TARGET" | "process.cwd()";
  let wikiDirSource: "CODEWIKI_WIKI_DIR" | "in-repo default";

  if (configuredWikiDir !== undefined) {
    if (!configuredWikiDir.trim()) {
      throw new WikiNotGeneratedError(
        "Invalid CodeWiki target configuration: CODEWIKI_WIKI_DIR is empty.",
      );
    }
    if (!configuredCwd?.trim()) {
      throw new WikiNotGeneratedError(
        "Invalid CodeWiki target configuration: CODEWIKI_WIKI_DIR must be " +
          "paired with CODEWIKI_TARGET.",
      );
    }
    if (!isAbsolute(configuredCwd) || !isAbsolute(configuredWikiDir)) {
      throw new WikiNotGeneratedError(
        "Invalid CodeWiki target configuration: CODEWIKI_TARGET and " +
          "CODEWIKI_WIKI_DIR must both be absolute paths.",
      );
    }
    if (callCwd && !samePath(callCwd, configuredCwd)) {
      throw new WikiNotGeneratedError(
        `Invalid CodeWiki target configuration: per-call cwd ${callCwd} ` +
          `does not match CODEWIKI_TARGET ${configuredCwd}. ` +
          "CODEWIKI_WIKI_DIR is bound to that source root; start a separate " +
          "CodeWiki MCP server for another project.",
      );
    }
    cwd = configuredCwd;
    wikiDir = configuredWikiDir;
    cwdSource = "CODEWIKI_TARGET";
    wikiDirSource = "CODEWIKI_WIKI_DIR";
  } else {
    cwd = callCwd ?? configuredCwd ?? process.cwd();
    wikiDir = join(cwd, WIKI_DIR);
    cwdSource = callCwd
      ? "call cwd"
      : configuredCwd !== undefined
        ? "CODEWIKI_TARGET"
        : "process.cwd()";
    wikiDirSource = "in-repo default";
  }

  try {
    const info = await stat(wikiDir);
    if (!info.isDirectory()) throw new Error("not a directory");
  } catch {
    throw new WikiNotGeneratedError(
      `Not a CodeWiki project: wiki directory ${wikiDir} ` +
        `(from ${wikiDirSource}) does not exist or is not a directory. ` +
        `Source root: ${cwd} (from ${cwdSource}).`,
    );
  }
  return { cwd, wikiDir };
}

function samePath(a: string, b: string): boolean {
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}
