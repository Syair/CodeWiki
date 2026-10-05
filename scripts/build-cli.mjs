/**
 * Bundle the headless CLI (P6, ADR-0059:102): `codewiki status`, `codewiki
 * index`, and the commands later phases add. Like the MCP server it runs
 * without the Next runtime, so esbuild bundles src/cli/main.ts into one ESM
 * artifact at dist/cli/cli.mjs, which bin/cli-commands.mjs imports.
 *
 * It shares build-mcp.mjs's settings (node-bundle.mjs) and the tree-sitter
 * runtime that script vendors into dist/node_modules: dist/cli/cli.mjs sits
 * one directory below dist/ exactly as dist/mcp/server.mjs does, so the
 * grammar probe in lib/drift/treesitter finds the same copy.
 *
 * Run via: pnpm build:dist (after prepare-standalone, which empties dist/),
 * or `pnpm build:cli` alone; build-mcp.mjs's gate checks this artifact too.
 */

import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { bundleForNode, root } from "./node-bundle.mjs";

const outdir = join(root, "dist", "cli");
const outfile = join(outdir, "cli.mjs");

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });
await bundleForNode({ entry: join(root, "src", "cli", "main.ts"), outfile });

console.log(`build-cli: assembled ${outfile}`);
