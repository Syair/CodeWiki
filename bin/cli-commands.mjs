#!/usr/bin/env node
/**
 * What the launcher does with a reserved command name (bin/command-names.mjs)
 * before it loads anything: tell a command from a directory that shares its
 * name, and hand the line to the headless CLI bundle.
 */

import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import process from "node:process";
import { RESERVED_COMMAND_NAMES } from "./command-names.mjs";

/** @type {readonly string[]} */
export const RESERVED_COMMANDS = RESERVED_COMMAND_NAMES;

/**
 * A reserved name that is also a directory here is ambiguous only when the
 * rest of the line is one the launcher could have taken: before the name was
 * reserved, `codewiki <dir> [--port N] [--no-open]` documented that
 * directory. That line is refused rather than guessed, with both spellings
 * that settle it. Any other argument (`--json`, `--source`, `rebuild`) is
 * the command's, so the command runs.
 */
export function collisionMessage(argv, cwd = process.cwd()) {
  const [name, ...rest] = argv;
  if (name === "serve") return null;
  const launcherLine = rest.every(
    (arg, i) => arg === "--no-open" || arg === "--port" || rest[i - 1] === "--port",
  );
  if (!launcherLine) return null;
  const path = resolve(cwd, name);
  if (!existsSync(path) || !statSync(path).isDirectory()) return null;
  return (
    `"${name}" is a CodeWiki command and also a directory here.\n` +
    `To run the command, name the source: codewiki ${name} --source .\n` +
    `To open the web app on that directory, run: codewiki serve ${name}`
  );
}

/**
 * Load the headless CLI bundle and run one command line through it. Imported
 * dynamically, as bin/codewiki-mcp.mjs does its bundle, so a tarball packed
 * without dist/ says what to do instead of throwing a module error.
 */
export async function runHeadless(argv, fail) {
  const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const bundle = join(pkgRoot, "dist", "cli", "cli.mjs");
  if (!existsSync(bundle)) {
    fail(
      `CLI bundle missing at ${bundle}.\n` +
        "If you are running from a source checkout, build it first:\n" +
        "  pnpm build:dist",
    );
  }
  const { run } = await import(pathToFileURL(bundle).href);
  return run(argv);
}
