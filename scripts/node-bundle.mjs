/**
 * The esbuild settings both node-side bundles share: the `codewiki-mcp`
 * server (build-mcp.mjs) and the headless CLI (build-cli.mjs). Each inlines
 * lib/wiki without the Next runtime and keeps the tree-sitter packages
 * external, resolved from the dist/node_modules that build-mcp.mjs vendors.
 */

import { build } from "esbuild";
import { copyFile, cp, mkdir, readdir } from "node:fs/promises";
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

/**
 * Vendor the external packages into `vendorDir`, the dist/node_modules both
 * bundles resolve through. Grammar packages vendor wasm-only (see above);
 * web-tree-sitter drops its debug build and sourcemap. A package that fails
 * to copy only warns: build-mcp.mjs's gate is what fails a dist without it.
 */
export async function vendorRuntime(vendorDir, label) {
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
      console.warn(`${label}: could not vendor ${pkg}: ${err.message}`);
    }
  }
}
