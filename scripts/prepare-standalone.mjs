/**
 * Assemble the publishable server bundle.
 *
 * `next build` with `output: "standalone"` emits .next/standalone/ with a
 * self-contained server.js + traced node_modules, but per Next.js docs the
 * static assets and public/ must be copied in by hand. This script produces
 * dist/ — the directory `bin/codewiki.mjs` runs and the `files` allowlist
 * publishes.
 *
 * Run via: pnpm build:dist
 */

import { cp, rm, mkdir, access, readdir, writeFile } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM_RUNTIME_PACKAGE, mermaidAliasTarget } from "./mermaid-runtime-packages.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const standalone = join(root, ".next", "standalone");
const dist = join(root, "dist");

/** Names the build that produced this dist/ — see the stamp written below. */
const BUILD_STAMP = ".codewiki-build.json";

async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

if (!(await exists(join(standalone, "server.js")))) {
  console.error(
    "prepare-standalone: .next/standalone/server.js not found — run `next build` first.",
  );
  process.exit(1);
}

const tracedAliasesDir = join(standalone, ".next", "node_modules");
const tracedNames = (await exists(tracedAliasesDir)) ? await readdir(tracedAliasesDir) : [];
const mermaidAliases = tracedNames.flatMap((name) => {
  const target = mermaidAliasTarget(name);
  return target ? [{ name, target }] : [];
});
const mermaidLinks = new Set(mermaidAliases.map(({ name }) => join(tracedAliasesDir, name)));

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

// Tracing sweeps the project root into .next/standalone (next.config.ts says
// why the excludes can't stop it), so copy only what the server runs from.
// Everything else there is the checkout: src/, docs/, .env, an older dist/.
const STANDALONE_RUNTIME = [".next", "node_modules", "package.json", "server.js"];

// Preserve Turbopack's external names as modules. Their trace links can point
// into the build machine's dependencies or to an excluded standalone path.
// Real modules can ship in npm tarballs and resolve the single installed copy.
for (const entry of STANDALONE_RUNTIME) {
  await cp(join(standalone, entry), join(dist, entry), {
    recursive: true,
    dereference: true,
    filter: (source) => !mermaidLinks.has(source),
  });
}
for (const { name, target } of mermaidAliases) {
  const directory = join(dist, ".next", "node_modules", name);
  // Turbopack uses require for jsdom and native import for the ESM packages.
  const specifier = JSON.stringify(target);
  const commonJs = target === JSDOM_RUNTIME_PACKAGE;
  const main = commonJs ? "index.cjs" : "index.mjs";
  const source = commonJs
    ? `module.exports = require(${specifier});\n`
    : `export * from ${specifier};\nexport { default } from ${specifier};\n`;
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "package.json"), `${JSON.stringify({ main, private: true })}\n`, "utf8");
  await writeFile(join(directory, main), source, "utf8");
}
await cp(join(root, ".next", "static"), join(dist, ".next", "static"), {
  recursive: true,
  dereference: true,
});
if (await exists(join(root, "public"))) {
  await cp(join(root, "public"), join(dist, "public"), {
    recursive: true,
    dereference: true,
  });
}

// dereference:true also materializes whatever *optional* native packages the
// publishing machine happened to resolve: sharp installs one @img/sharp-<os>-
// <arch> prebuild, so a Windows publish bakes a win32-only .node into the
// tarball (and a Linux publish would swap it, regressing Windows users). The
// image optimizer is off (next.config.ts `images.unoptimized`), so nothing
// loads it — prune it rather than ship one platform's dead payload.
for (const pkg of ["sharp", "@img"]) {
  await rm(join(dist, "node_modules", pkg), { recursive: true, force: true });
}

// Next tracing can copy the repo's .gitignore, whose /.next and /node_modules
// rules strip the assembled runtime from npm pack. Allowlist the built files
// here so traced checkout files such as .env still stay out of the tarball.
await writeFile(join(dist, ".npmignore"), [
  "/*",
  "!/.codewiki-build.json",
  "!/.next/",
  "!/cli/",
  "!/mcp/",
  "!/node_modules/",
  "!/package.json",
  "!/public/",
  "!/server.js",
  "",
].join("\n"), "utf8");

// A stamp, so a test can tell a dist/ built from the current excludes from one
// left by an older layout. Without it a stale tree fails the exclusion test for
// a reason that has nothing to do with the working copy.
await writeFile(
  join(dist, BUILD_STAMP),
  `${JSON.stringify({ builtAt: new Date().toISOString() }, null, 2)}\n`,
  "utf8",
);

console.log(`prepare-standalone: assembled ${dist}`);
