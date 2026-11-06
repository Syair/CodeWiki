#!/usr/bin/env node
/**
 * `codewiki-mcp` — the live agent endpoint (ADR-0020).
 *
 * A stdio MCP server an external agent registers as `command: "codewiki-mcp"`.
 * It exposes the wiki's read surface (routing map, pages, source windows,
 * search, coverage, drift, the import graph) and the Direct-authoring writes
 * (save_page, revalidate_page, repair_crosslink — withheld under
 * CODEWIKI_MCP_READONLY), operating on the codebase named by CODEWIKI_TARGET
 * (or the current directory) and, when configured, the out-of-repo wiki named
 * by CODEWIKI_WIKI_DIR. See the bundle entry at src/lib/mcp/main.ts and the
 * tool list in src/lib/mcp/tool-names.ts.
 *
 * This shim just loads the esbuild bundle, which runs the server on import.
 */

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import process from "node:process";
import { nodeFloorFailure } from "./node-floor.mjs";

function fail(message) {
  console.error(`codewiki-mcp: ${message}`);
  process.exit(1);
}

// An agent that spawned this over stdio sees nothing but a dead pipe when the
// bundle fails to load on an old Node, so say what went wrong
// (bin/node-floor.mjs).
const belowFloor = nodeFloorFailure();
if (belowFloor) fail(belowFloor);

// Loaded dynamically, not with a static import: a static import is hoisted
// above the version guard, and a tarball packed with --ignore-scripts (which
// skips the prepack build) has no dist/mcp at all — a bare ERR_MODULE_NOT_FOUND
// stack tells the operator nothing about what to do next.
const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bundle = join(pkgRoot, "dist", "mcp", "server.mjs");
if (!existsSync(bundle)) {
  fail(
    `MCP bundle missing at ${bundle}.\n` +
      "If you are running from a source checkout, build it first:\n" +
      "  pnpm build:dist",
  );
}

await import(pathToFileURL(bundle).href);
