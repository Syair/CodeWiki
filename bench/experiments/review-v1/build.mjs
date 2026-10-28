/**
 * Bundle the stage-0 replay the way scripts/build-bench.mjs bundles the
 * benchmark (same reasons: CJS repository, ESM-only MDX chain), into
 * `.bench/review-v1-replay.mjs`.
 *
 *   node bench/experiments/review-v1/build.mjs && node .bench/review-v1-replay.mjs
 */

import { build } from "esbuild";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..", "..");

await build({
  entryPoints: { "review-v1-replay": join(here, "replay.ts") },
  outdir: join(root, ".bench"),
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  packages: "external",
  sourcemap: "inline",
  logLevel: "warning",
  alias: { "@": join(root, "src") },
});
