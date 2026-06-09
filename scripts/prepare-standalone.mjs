/**
 * Assemble the publishable server bundle (ADR-0008).
 *
 * `next build` with `output: "standalone"` emits .next/standalone/ with a
 * self-contained server.js + traced node_modules, but per Next.js docs the
 * static assets and public/ must be copied in by hand. This script produces
 * dist/ — the directory `bin/codewiki.mjs` runs and the `files` allowlist
 * publishes.
 *
 * Run via: pnpm build:dist
 */

import { cp, rm, mkdir, access } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const standalone = join(root, ".next", "standalone");
const dist = join(root, "dist");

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

console.log(`prepare-standalone: assembled ${dist}`);
