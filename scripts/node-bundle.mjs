/**
 * The esbuild settings both node-side bundles share: the `codewiki-mcp`
 * server (build-mcp.mjs) and the headless CLI (build-cli.mjs). Each inlines
 * lib/wiki without the Next runtime and keeps the tree-sitter packages
 * external, resolved from the dist/node_modules that build-mcp.mjs vendors.
 */

import { build } from "esbuild";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Packages kept external (resolved at runtime) and vendored next to the bundles.
export const EXTERNAL_PACKAGES = [
  "web-tree-sitter",
  "tree-sitter-typescript",
  "tree-sitter-javascript",
  "tree-sitter-python",
  "tree-sitter-go",
  "tree-sitter-rust",
  "tree-sitter-java",
];

/** Bundle one entry point into one ESM file for node. */
export async function bundleForNode({ entry, outfile }) {
  await build({
    entryPoints: [entry],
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
    // "unused", so at runtime the constructor argument is undefined and the bundle
    // crashes on boot with `TypeError: Class2 is not a constructor` the first time
    // any zod schema is built. Ignoring the annotations keeps the classes; the
    // dead-code we forgo eliminating is negligible for a node-side bundle.
    ignoreAnnotations: true,
    logLevel: "info",
  });
}
