#!/usr/bin/env node
/**
 * The machine-local CodeWiki home, `~/.codewiki`: state that belongs to this
 * user on this machine and to no project wiki (the project registry,
 * credentials, decision settings, the wiki write leases, the running server's
 * discovery file). One function, read at call time, so pointing `HOME` (or
 * `USERPROFILE`) elsewhere moves all of it at once, tests included.
 *
 * Dependency-free, like every module here: the launcher writes into it too.
 */

import { homedir } from "node:os";
import { join } from "node:path";

/** `~/.codewiki`, resolved now. */
export function userStateDir() {
  return join(homedir(), ".codewiki");
}
