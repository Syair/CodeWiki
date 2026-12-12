#!/usr/bin/env node
/**
 * The command names `codewiki` reserves.
 * The launcher must recognize them before it loads anything
 * (bin/cli-commands.mjs), and the headless CLI bundle gives each its command
 * (src/cli/main.ts), so both read this one list. `serve` is the web launcher
 * itself.
 *
 * Dependency-free, like every module here: the launcher imports it first.
 */

export const RESERVED_COMMAND_NAMES = /** @type {const} */ ([
  "status",
  "sweep",
  "index",
  "pr-body",
  "pr",
  "revalidate",
  "project-id",
  "feature-map",
  "workspace-map",
  "workspace-impact",
  "workspace-discovery",
  "serve",
]);
