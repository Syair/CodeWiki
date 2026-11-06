#!/usr/bin/env node
/**
 * What the web launcher (bin/codewiki.mjs) reads of the machine it runs on,
 * kept apart from the launcher's top-level effects so each rule is testable
 * without starting a server.
 *
 * Dependency-free, like every module here: the launcher imports it first.
 */

import { readEnvFlag } from "./env-flag.mjs";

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
