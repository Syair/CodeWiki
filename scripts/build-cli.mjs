/**
 * Bundle the headless CLI (P6, ADR-0059:102): `codewiki status`, `codewiki
 * sweep`, `codewiki index`, and the commands later phases add. Like the MCP
 * server it runs without the Next runtime, so esbuild bundles
 * src/cli/main.ts into one ESM artifact at dist/cli/cli.mjs, which
 * bin/cli-commands.mjs imports.
 *
 * It shares build-mcp.mjs's settings (node-bundle.mjs) and the tree-sitter
 * runtime that script vendors into dist/node_modules: dist/cli/cli.mjs sits
 * one directory below dist/ exactly as dist/mcp/server.mjs does, so the
 * grammar probe in lib/code/treesitter finds the same copy.
 *
 * `--dist <dir>` builds a self-contained package instead, bundle and vendored
 * runtime both under <dir>, for scripts/cli-bundle.test.ts: a test that
 * rebuilt the repository's own dist/ would race scripts/mcp-bundle.test.ts,
 * which rebuilds and serves from it in a parallel worker.
 *
 * Run via: pnpm build:dist (after prepare-standalone, which empties dist/),
 * or `pnpm build:cli` alone; build-mcp.mjs's gate checks this artifact too.
 */

import { mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { bundleIn, DIST_DIR } from "../bin/dist-layout.mjs";
import { bundleForNode, root, vendorRuntime } from "./node-bundle.mjs";

const distFlag = process.argv.indexOf("--dist");
const dist = distFlag === -1 ? join(root, DIST_DIR) : resolve(process.argv[distFlag + 1]);
const outfile = bundleIn(dist, "cli");
const outdir = dirname(outfile);

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });
await bundleForNode({ entry: join(root, "src", "cli", "main.ts"), outfile });
if (distFlag !== -1) await vendorRuntime(join(dist, "node_modules"), "build-cli");

console.log(`build-cli: assembled ${outfile}`);
