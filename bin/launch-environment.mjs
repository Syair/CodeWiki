#!/usr/bin/env node
/**
 * What the web launcher (bin/codewiki.mjs) reads of the machine it runs on,
 * kept apart from the launcher's top-level effects so each rule is testable
 * without starting a server.
 *
 * Dependency-free, like every module here: the launcher imports it first.
 */

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readEnvFlag } from "./env-flag.mjs";

/** @param {string | null} argument @param {string | undefined} env @param {string} cwd */
export function launchTarget(argument, env, cwd) {
  const configured = env?.trim() ? env : null;
  return {
    target: resolve(cwd, argument ?? configured ?? "."),
    source: argument !== null ? "path" : configured ? "CODEWIKI_TARGET" : "cwd",
  };
}

/**
 * Whether to open the default browser on the served URL: not under
 * `--no-open` or `CODEWIKI_NO_OPEN`, and not on a Linux with no display
 * (headless, or WSL without an X server).
 *
 * @param {{ noOpenFlag: boolean, env: Record<string, string | undefined>, platform: string }} input
 * @returns {boolean}
 */
export function shouldOpenBrowser({ noOpenFlag, env, platform }) {
  if (noOpenFlag || readEnvFlag("CODEWIKI_NO_OPEN", env.CODEWIKI_NO_OPEN, false)) return false;
  if (
    platform !== "win32" &&
    platform !== "darwin" &&
    !env.DISPLAY &&
    !env.WAYLAND_DISPLAY
  ) {
    return false;
  }
  return true;
}

/**
 * Whether `dir` sits inside a git work tree: it or an ancestor holds a `.git`
 * (a directory, or the file a linked worktree or submodule has). A source
 * root below the repository's top level, such as a monorepo package, is a
 * supported target (bin/codewiki-drift-nudge.mjs), so its own missing `.git`
 * is no reason to warn.
 *
 * @param {string} dir An absolute path.
 * @param {(path: string) => boolean} [exists]
 * @returns {boolean}
 */
export function insideGitWorkTree(dir, exists = existsSync) {
  for (let current = dir; ; current = dirname(current)) {
    if (exists(join(current, ".git"))) return true;
    if (dirname(current) === current) return false;
  }
}
