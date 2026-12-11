/**
 * Bundle the `codewiki-mcp` stdio server.
 *
 * The live endpoint must run without the Next runtime, so it can't reuse the
 * Next standalone bundle. esbuild bundles src/lib/mcp/main.ts (with lib/wiki
 * inlined) into a single ESM artifact at dist/mcp/server.mjs, which bin/
 * codewiki-mcp.mjs imports.
 *
 * tree-sitter (web-tree-sitter + grammar .wasm) stays external: it is loaded
 * via fs at runtime (drift capture; best-effort, degrades gracefully when
 * absent), so its packages are copied next to the bundle as local runtime
 * assets. The MDX compiler is bundled because externalizing only its top-level
 * package omits transitive peers in clean npm installs. The Mermaid runtime
 * is external because jsdom needs its package-relative assets and Mermaid
 * needs the DOMPurify instance the validator initialized.
 *
 * Run via: pnpm build:dist — this script runs last and asserts the assembled
 * dist/ is complete, so running it alone (without prepare-standalone) fails.
 */

import { existsSync } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DIST_DIR, distBundle } from "../bin/dist-layout.mjs";
import { bundleForNode, root, TREE_SITTER_PACKAGES, vendorRuntime } from "./node-bundle.mjs";

const outfile = distBundle(root, "mcp");
const outdir = dirname(outfile);
// The headless CLI bundle (build-cli.mjs), which runs before this script and
// shares the runtime vendored below; the gate at the end checks it too.
const cliBundle = distBundle(root, "cli");

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });

await bundleForNode({ entry: join(root, "src", "lib", "mcp", "main.ts"), outfile });

// Vendor the external packages into dist/node_modules, shared with the Next
// standalone server. Node resolves imports from dist/mcp/server.mjs through
// this parent directory, so a second dist/mcp/node_modules copy only bloats
// installs without isolating anything. The .wasm binaries inside are located
// by fs, not by resolution — lib/code/treesitter probes for this exact
// directory, so the two must move together.
// Grammar packages vendor wasm-only (see node-bundle.mjs); web-tree-sitter drops its
// debug build and sourcemap.
const vendorDir = join(root, DIST_DIR, "node_modules");
await vendorRuntime(vendorDir, "build-mcp");

// This is the last step of `build:dist`, and the only place that sees the whole
// artifact — so gate it here. A partial dist is invisible until a user hits it:
// bin/codewiki.mjs runs dist/server.js, bin/codewiki-mcp.mjs imports
// dist/mcp/server.mjs, and the vendoring loop above only *warns* when a package
// fails to copy, which would ship an MCP server whose parser never initializes.
//
// `--mcp-only` narrows the gate to the artifacts this script itself produces,
// skipping the Next standalone ones. It exists so the MCP bundle can be built
// and smoke-tested on its own (scripts/mcp-bundle.test.ts) without a multi-
// minute `next build` — the regressions this gate exists to catch all live on
// the MCP side. The default stays the whole-artifact check.
const mcpOnly = process.argv.includes("--mcp-only");
const missing = [];
const required = mcpOnly
  ? [outfile]
  : [distBundle(root, "server"), join(root, DIST_DIR, ".next", "static"), cliBundle, outfile];
for (const artifact of required) {
  if (!existsSync(artifact)) missing.push(artifact);
}
for (const pkg of TREE_SITTER_PACKAGES) {
  const dir = join(vendorDir, pkg);
  const hasWasm =
    existsSync(dir) && (await readdir(dir)).some((entry) => entry.endsWith(".wasm"));
  if (!hasWasm) missing.push(join(dir, "*.wasm"));
}
if (missing.length > 0) {
  console.error(
    `build-mcp: incomplete dist — missing:\n${missing.map((p) => `  ${p}`).join("\n")}\n` +
      (mcpOnly ? "The MCP bundle itself is incomplete." : "Run the full pipeline: pnpm build:dist"),
  );
  process.exit(1);
}

console.log(`build-mcp: assembled ${outfile}`);
