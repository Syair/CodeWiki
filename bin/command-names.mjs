#!/usr/bin/env node
/**
 * The command names `codewiki` reserves (ADR-0059:102), in that ADR's order.
 * The launcher must recognize them before it loads anything
 * (bin/cli-commands.mjs), and the headless CLI bundle gives each its command
 * (src/cli/main.ts), so both read this one list. `serve` is the web launcher
 * itself. A name with no command yet is reserved all the same, so a directory
 * sharing it is caught by the launcher's collision error today rather than
 * silently changing meaning when its command ships.
 *
 * Dependency-free, like every module here: the launcher imports it first.
 */

export const RESERVED_COMMAND_NAMES = /** @type {const} */ ([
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
]);
