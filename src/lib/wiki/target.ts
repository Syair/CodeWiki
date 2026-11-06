import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  effectiveWikiDir,
  getCurrentProject,
  getProjectByPath,
  type Project,
} from "@/lib/projects/registry";
import { pairWikiTarget } from "../../../bin/wiki-target-rules.mjs";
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
 * The pairing rules (`bin/wiki-target-rules.mjs`, shared with the drift
 * nudge): by default `cwd = callCwd ?? CODEWIKI_TARGET ?? process.cwd()` with
 * the in-repo wiki dir; an out-of-repo wiki is the absolute, process-scoped
 * pair `CODEWIKI_TARGET` + `CODEWIKI_WIKI_DIR`.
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
  const pairing = pairWikiTarget({
    callCwd,
    target: configured.target ?? process.env.CODEWIKI_TARGET,
    wikiDir: configured.wikiDir ?? process.env.CODEWIKI_WIKI_DIR,
    processCwd: process.cwd(),
    names: configured.names,
  });
  if (!pairing.ok) {
    throw new WikiNotGeneratedError(
      `Invalid CodeWiki target configuration: ${pairing.problem}` +
        (pairing.rule === "call-mismatch"
          ? " Start a separate CodeWiki MCP server for another project."
          : ""),
    );
  }
  const { cwd, wikiDir, cwdSource, wikiDirSource } = pairing;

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
