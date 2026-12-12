#!/usr/bin/env node
/**
 * What the launcher does with a reserved command name (bin/command-names.mjs)
 * before it loads anything: tell a command from a directory that shares its
 * name, and hand the line to the headless CLI bundle.
 */

import { existsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import process from "node:process";
import { bundleMissingMessage, distBundle } from "./dist-layout.mjs";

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
    (name === "workspace-impact" || name === "workspace-discovery"
      ? `To run the command, choose a subcommand: codewiki ${name} ${name === "workspace-impact" ? "summary" : "start"} --help\n`
      : `To run the command, name the source: codewiki ${name} --source .\n`) +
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
  const bundle = distBundle(pkgRoot, "cli");
  if (!existsSync(bundle)) fail(bundleMissingMessage("cli", bundle));
  const { run } = await import(pathToFileURL(bundle).href);
  return run(argv);
}
