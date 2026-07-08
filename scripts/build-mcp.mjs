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
 *   - the generation validator (next-mdx-remote/rsc + React + the MDX
 *     components, reached only by `expand`'s dynamic import of generate-page).
 * Their packages are copied next to the bundle as a local node_modules so the
 * external imports resolve from the published artifact.
 *
 * Run via: pnpm build:dist  (or `node scripts/build-mcp.mjs` after `next build`).
 */

import { build } from "esbuild";
import { cp, mkdir, rm } from "node:fs/promises";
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
  "next-mdx-remote",
  "react",
  "react-dom",
];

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

// Vendor the external packages so their bare imports resolve from dist/mcp.
const vendorDir = join(outdir, "node_modules");
for (const pkg of EXTERNAL_PACKAGES) {
  const from = join(root, "node_modules", pkg);
  const to = join(vendorDir, pkg);
  try {
    await cp(from, to, { recursive: true, dereference: true });
  } catch (err) {
    console.warn(`build-mcp: could not vendor ${pkg}: ${err.message}`);
  }
}

console.log(`build-mcp: assembled ${outfile}`);
