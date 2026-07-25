/**
 * Bundle the `codewiki-mcp` stdio server (ADR-0020).
 *
 * The live endpoint must run without the Next runtime, so it can't reuse the
 * Next standalone bundle. esbuild bundles src/lib/mcp/main.ts (with lib/wiki
 * inlined) into a single ESM artifact at dist/mcp/server.mjs, which bin/
 * codewiki-mcp.mjs imports.
 *
 * Two subgraphs stay external because they resolve native/runtime assets at
 * load time and don't belong inlined in a node binary:
 *   - tree-sitter (web-tree-sitter + grammar .wasm) — loaded via fs at runtime
 *     (drift capture; best-effort, degrades gracefully when absent).
 * The tree-sitter packages are copied next to the bundle as local runtime
 * assets. The MDX validation chain is bundled: externalizing only its top-level
 * package previously omitted transitive peers in clean npm installs.
 *
 * Run via: pnpm build:dist — this script runs last and asserts the assembled
 * dist/ is complete, so running it alone (without prepare-standalone) fails.
 */

import { build } from "esbuild";
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outdir = join(root, "dist", "mcp");
const outfile = join(outdir, "server.mjs");

// Packages kept external (resolved at runtime) and vendored next to the bundle.
const EXTERNAL_PACKAGES = [
  "web-tree-sitter",
  "tree-sitter-typescript",
  "tree-sitter-javascript",
  "tree-sitter-python",
  "tree-sitter-go",
  "tree-sitter-rust",
  "tree-sitter-java",
];

// Grammar packages are never imported as modules — `Language.load` reads the
// package-root `.wasm` via fs (lib/drift/treesitter). Vendoring the whole
// package would ship multi-MB `src/parser.c` sources and native prebuilds for
// six platforms that the WASM runtime never touches (~100 MB unpacked), so
// these vendor as package.json + *.wasm only.
const WASM_ONLY_PACKAGES = new Set([
  "tree-sitter-typescript",
  "tree-sitter-javascript",
  "tree-sitter-python",
  "tree-sitter-go",
  "tree-sitter-rust",
  "tree-sitter-java",
]);

/** Vendor just a package's manifest and its package-root .wasm binaries. */
async function vendorWasmOnly(pkg, vendorDir) {
  const from = join(root, "node_modules", pkg);
  const to = join(vendorDir, pkg);
  await mkdir(to, { recursive: true });
  await copyFile(join(from, "package.json"), join(to, "package.json"));
  for (const entry of await readdir(from)) {
    if (entry.endsWith(".wasm")) {
      await copyFile(join(from, entry), join(to, entry));
    }
  }
}

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });

await build({
  entryPoints: [join(root, "src", "lib", "mcp", "main.ts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  // Mirror tsconfig's "@/*" → "src/*" path alias.
  alias: { "@": join(root, "src") },
  // The generation validator drags CSS through the component tree; it's
  // external anyway, but guard the loader so a stray import can't fail the build.
  external: [...EXTERNAL_PACKAGES, "*.css"],
  // ESM output needs a CommonJS shim for any transitive `require(...)`.
  banner: {
    js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);",
  },
  // zod v4 marks its internal schema factories `@__NO_SIDE_EFFECTS__` and builds
  // each schema via `new SomeZodClass(...)`, passing the class in as an argument.
  // Honouring those annotations, esbuild tree-shakes the class definitions as
  // "unused", so at runtime the constructor argument is undefined and the server
  // crashes on boot with `TypeError: Class2 is not a constructor` the first time
  // any zod schema is built. Ignoring the annotations keeps the classes; the
  // dead-code we forgo eliminating is negligible for a node-side bundle.
  ignoreAnnotations: true,
  logLevel: "info",
});

// Vendor the external packages into dist/node_modules, shared with the Next
// standalone server. Node resolves imports from dist/mcp/server.mjs through
// this parent directory, so a second dist/mcp/node_modules copy only bloats
// installs without isolating anything. The .wasm binaries inside are located
// by fs, not by resolution — lib/drift/treesitter probes for this exact
// directory, so the two must move together.
// Grammar packages vendor wasm-only (see above); web-tree-sitter drops its
// debug build and sourcemap.
const vendorDir = join(root, "dist", "node_modules");
await mkdir(vendorDir, { recursive: true });
for (const pkg of EXTERNAL_PACKAGES) {
  const from = join(root, "node_modules", pkg);
  const to = join(vendorDir, pkg);
  try {
    if (WASM_ONLY_PACKAGES.has(pkg)) {
      await vendorWasmOnly(pkg, vendorDir);
    } else if (pkg === "web-tree-sitter") {
      await cp(from, to, {
        recursive: true,
        dereference: true,
        filter: (src) => {
          const p = src.replace(/\\/g, "/");
          return !p.includes("/web-tree-sitter/debug") && !p.endsWith(".wasm.map");
        },
      });
    } else {
      await cp(from, to, { recursive: true, dereference: true });
    }
  } catch (err) {
    console.warn(`build-mcp: could not vendor ${pkg}: ${err.message}`);
  }
}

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
  : [join(root, "dist", "server.js"), join(root, "dist", ".next", "static"), outfile];
for (const artifact of required) {
  if (!existsSync(artifact)) missing.push(artifact);
}
for (const pkg of EXTERNAL_PACKAGES) {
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
