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

import { cp, rm, mkdir, access, writeFile } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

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

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

// dereference:true materializes pnpm's symlinked store into real files —
// junction-style links would dangle once they're copied out of .next/.
await cp(standalone, dist, { recursive: true, dereference: true });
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
