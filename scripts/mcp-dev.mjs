/**
 * Dev launcher for the `codewiki-mcp` stdio server: build the ESM bundle, then
 * run it in-process.
 *
 * The server cannot run from source under tsx: without `"type": "module"` tsx
 * transpiles the tree to CJS, and the save_page compile gate's lazy import of
 * next-mdx-remote reaches estree-walker@3, whose exports map is ESM-only — the
 * CJS require() throws before the gate can compile anything. The esbuild
 * bundle (scripts/build-mcp.mjs) inlines that chain as ESM, so dev runs the
 * same artifact shape production does (bin/codewiki-mcp.mjs).
 *
 * Building on every launch trades a few seconds of startup for never serving
 * a stale bundle. All build output is routed to stderr: stdout belongs to the
 * JSON-RPC transport from the first byte.
 */

import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import process from "node:process";
import { distBundle } from "../bin/dist-layout.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// stdio: stdin ignored, stdout → parent stderr (fd 2) so a console.log in the
// build script can never corrupt the MCP protocol stream.
const build = spawnSync(
  process.execPath,
  [join(root, "scripts", "build-mcp.mjs"), "--mcp-only"],
  { stdio: ["ignore", 2, 2] },
);
if (build.status !== 0) {
  console.error("codewiki-mcp: bundle build failed; see output above.");
  process.exit(build.status ?? 1);
}

await import(pathToFileURL(distBundle(root, "mcp")).href);
