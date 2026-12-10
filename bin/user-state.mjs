#!/usr/bin/env node
/**
 * The machine-local CodeWiki home, `~/.codewiki`: state that belongs to this
 * user on this machine and to no project wiki (the project registry,
 * credentials, decision settings, the wiki write leases, the running server's
 * discovery file). Browser tests set CODEWIKI_TEST_STATE_DIR to an absolute,
 * disposable state directory while keeping the OS home for Git and Playwright.
 *
 * Dependency-free, like every module here: the launcher writes into it too.
 */

import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export const TEST_STATE_DIR_ENV = "CODEWIKI_TEST_STATE_DIR";

function isFullyQualifiedWindowsPath(path) {
  const drive = /^(?:\\\\\?\\)?[a-z]:[\\/]/i;
  const unc = /^(?:\\\\\?\\UNC\\|[\\/]{2}(?![?.][\\/]))[^\\/]+[\\/]+[^\\/]+(?:[\\/]|$)/i;
  return drive.test(path) || unc.test(path);
}

/** `~/.codewiki` or the test directory, resolved at call time. */
export function userStateDir() {
  const testDir = process.env[TEST_STATE_DIR_ENV];
  if (testDir !== undefined) {
    if (process.platform === "win32") {
      if (!isFullyQualifiedWindowsPath(testDir)) {
        throw new Error(`${TEST_STATE_DIR_ENV} must be a fully qualified Windows path with a drive letter or UNC share.`);
      }
    } else if (!isAbsolute(testDir)) {
      throw new Error(`${TEST_STATE_DIR_ENV} must be an absolute path.`);
    }
    return testDir;
  }
  return join(homedir(), ".codewiki");
}

/** The pre-migration secrets file belongs only to the regular user profile. */
export function legacyUserSecretsPath() {
  return process.env[TEST_STATE_DIR_ENV] === undefined ? join(homedir(), "secrets.json") : undefined;
}
