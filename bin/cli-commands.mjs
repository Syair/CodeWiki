#!/usr/bin/env node
/**
 * The command names `codewiki` reserves (ADR-0059:102), for the launcher to
 * recognize before it loads anything. The headless CLI bundle declares the
 * same names with their commands (src/cli/main.ts RESERVED_COMMANDS); a test
 * holds the two lists equal. `serve` is the web launcher itself.
 */

import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import process from "node:process";

export const RESERVED_COMMANDS = [
  "status",
  "sweep",
  "index",
  "check-writes",
  "attestations",
  "pr-body",
  "pr",
  "revalidate",
  "acknowledge",
  "normalize",
  "serve",
];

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
