import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  effectiveWikiDir,
  getCurrentProject,
  type Project,
} from "@/lib/projects/registry";
import { OperationError } from "@/lib/outcome";
import { pairWikiTarget } from "../../../../bin/wiki-target-rules.mjs";
import { WIKI_DIR } from "./layout";

/**
 * A resolved **WikiTarget** (COD-44): the source root the running process is
 * documenting (`cwd`) paired with the directory its wiki is written to and read
 * from (`wikiDir`). "Which codebase, which wiki dir" is one decision; this is
 * its single shape, resolved once per request/render boundary and threaded into
 * the wiki layer as explicit values rather than re-derived in leaf code.
 *
 * Two sibling adapters resolve it, co-located here: {@link resolveAppWikiTarget}
 * (the registry-aware GUI path) and {@link resolveAgentWikiTarget} (the
 * environment-aware Live-endpoint path). The two diverge by design.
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
 * disk), or a target configuration that cannot name one. A *domain* condition,
 * not a transport fault: a `not-found` refusal the Live endpoint reports as an
 * agent-facing error result and the CLI as a configuration error.
 */
export class WikiNotGeneratedError extends OperationError {
  constructor(message: string) {
    super("not-found", message);
    this.name = "WikiNotGeneratedError";
  }
}

/**
 * The **app** adapter for reader pages: resolve `{ cwd, wikiDir }`
 * for the desktop app's current project, honouring a project's `outputPath`
 * override. API routes resolve through `requireProjectTarget`
 * instead, which refuses a request that names no registered project.
 *
 * `wikiDir` comes from the registry; with no current project (the registry
 * bootstrap normally records one from `CODEWIKI_TARGET` or the process cwd)
 * it falls back to that same chain and the in-repo `.codewiki/`. No existence
 * validation — the GUI tolerates a not-yet-generated wiki. (The MCP adapter
 * validates instead; that asymmetry is deliberate.)
 */
export async function resolveAppWikiTarget(): Promise<WikiTarget> {
  // Resolve the project exactly once at this render boundary: another tab
  // may switch the global selection after the first await, but every
  // downstream reader must stay on this snapshot.
  const project = await getCurrentProject();
  const cwd = project?.path ?? process.env.CODEWIKI_TARGET ?? process.cwd();
  const wikiDir = project ? effectiveWikiDir(project) : join(cwd, WIKI_DIR);
  return freezeWikiTarget({ cwd, wikiDir, project: project ?? undefined });
}

/**
 * The app target of one registered project: the pairing
 * {@link resolveAppWikiTarget} makes for the current project, for a project a
 * request named itself (a canonical reader URL, or the Project id an API
 * request carries).
 */
export function appWikiTargetFor(project: Project): WikiTarget & { project: Readonly<Project> } {
  return freezeWikiTarget({
    cwd: project.path,
    wikiDir: effectiveWikiDir(project),
    project,
  }) as WikiTarget & { project: Readonly<Project> };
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
 * Materialize an immutable request snapshot, so callers cannot mutate the
 * identity they are using for the remainder of a request.
 */
function freezeWikiTarget(target: WikiTarget): WikiTarget {
  const project = target.project ? Object.freeze({ ...target.project }) : undefined;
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
