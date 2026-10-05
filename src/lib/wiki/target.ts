import { stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import {
  containsPath,
  effectiveWikiDir,
  getCurrentProject,
  getProjectByPath,
  type Project,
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
export type WikiTarget = {
  cwd: string;
  wikiDir: string;
  /**
   * The registry project read at the same request boundary as `cwd` and
   * `wikiDir` (app targets only).  Keeping it on the target prevents a leaf
   * reader from consulting the mutable global selection again mid-request.
   */
  readonly project?: Readonly<Project>;
};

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
  // Resolve the project exactly once at this request/render boundary.  In the
  // no-override path this deliberately avoids `getTargetCwd()` followed by a
  // second registry lookup: another tab may switch the global selection after
  // the first await, but every downstream reader must stay on this snapshot.
  const project =
    opts.cwd !== undefined
      ? await getProjectByPath(opts.cwd)
      : await getCurrentProject();
  const cwd = opts.cwd ?? project?.path ?? process.env.CODEWIKI_TARGET ?? process.cwd();
  const wikiDir = project ? effectiveWikiDir(project) : join(cwd, WIKI_DIR);
  return freezeWikiTarget({ cwd, wikiDir, project: project ?? undefined });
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
  /**
   * The pair given in place of the env, under the same rules: the headless
   * CLI's `--source`/`--wiki`, which are CODEWIKI_TARGET/CODEWIKI_WIKI_DIR by
   * another name. A field left out falls back to its variable. `names` are
   * what the messages call the two, so a refusal names the flag or default
   * the caller actually used.
   */
  configured: {
    target?: string;
    wikiDir?: string;
    names?: { target?: string; wikiDir?: string };
  } = {},
): Promise<WikiTarget> {
  const configuredCwd = configured.target ?? process.env.CODEWIKI_TARGET;
  const configuredWikiDir = configured.wikiDir ?? process.env.CODEWIKI_WIKI_DIR;
  const targetName = configured.names?.target ?? "CODEWIKI_TARGET";
  const wikiName = configured.names?.wikiDir ?? "CODEWIKI_WIKI_DIR";

  let cwd: string;
  let wikiDir: string;
  let cwdSource: string;
  let wikiDirSource: string;

  if (configuredWikiDir !== undefined) {
    if (!configuredWikiDir.trim()) {
      throw new WikiNotGeneratedError(
        `Invalid CodeWiki target configuration: ${wikiName} is empty.`,
      );
    }
    if (!configuredCwd?.trim()) {
      throw new WikiNotGeneratedError(
        `Invalid CodeWiki target configuration: ${wikiName} must be paired with ${targetName}.`,
      );
    }
    if (!isAbsolute(configuredCwd) || !isAbsolute(configuredWikiDir)) {
      throw new WikiNotGeneratedError(
        `Invalid CodeWiki target configuration: ${targetName} and ${wikiName} must both be absolute paths.`,
      );
    }
    // The rule the registry applies to an outputPath (ADR-0023), for the same
    // reason and one more: CodeWiki writes and relocates the wiki dir as a
    // directory it owns, and a wiki dir holding the source root has no
    // deployment shape to derive, since its Pages would sit among the very
    // code they cite (ADR-0059).
    if (containsPath(configuredWikiDir, configuredCwd)) {
      throw new WikiNotGeneratedError(
        `Invalid CodeWiki target configuration: ${wikiName} ` +
          `${configuredWikiDir} is ${targetName} ${configuredCwd} or contains it. ` +
          "Point it at a directory CodeWiki can own outright.",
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
    cwdSource = targetName;
    wikiDirSource = wikiName;
  } else {
    cwd = callCwd ?? configuredCwd ?? process.cwd();
    wikiDir = join(cwd, WIKI_DIR);
    cwdSource = callCwd
      ? "call cwd"
      : configuredCwd !== undefined
        ? targetName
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
  return freezeWikiTarget({ cwd, wikiDir });
}

/**
 * Materialize an immutable request snapshot.  Registry records contain a few
 * array-valued fields; copy and freeze those too so callers cannot mutate the
 * identity/metadata they are using for the remainder of a request.
 */
function freezeWikiTarget(target: WikiTarget): WikiTarget {
  const project = target.project
    ? Object.freeze({
        ...target.project,
        ...(target.project.planningDecisions
          ? { planningDecisions: Object.freeze([...target.project.planningDecisions]) }
          : {}),
      })
    : undefined;
  // Keep the historical enumerable `{ cwd, wikiDir }` shape for callers that
  // serialize/log a target, while still exposing the request snapshot through
  // normal property access and destructuring.
  const result = { cwd: target.cwd, wikiDir: target.wikiDir } as WikiTarget;
  if (project) {
    Object.defineProperty(result, "project", {
      value: project,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }
  return Object.freeze(result);
}

function samePath(a: string, b: string): boolean {
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}
