/**
 * Bundle the benchmark scripts (COD-205) and `pnpm categorize`.
 *
 * `tsx scripts/bench.ts` cannot work here for the same reason `pnpm mcp:dev`
 * bundles instead of running from source: this repository is CJS, so tsx
 * compiles every imported `.ts` to CJS, and the MDX validation chain that Page
 * generation runs through depends on ESM-only packages whose `exports` map has
 * no `require` condition. The failure is a resolution error deep in a
 * dependency, nowhere near the code that caused it.
 *
 * So esbuild transpiles CodeWiki's own TypeScript into an ESM entry point — and
 * **nothing else**. `packages: "external"` leaves every `node_modules` import as
 * a real `import` that Node resolves natively, which matters for more than
 * ESM-only packages:
 *
 *   A dependency that reads its own assets off disk resolves them from *its*
 *   `__dirname`. Inline it into a single-file bundle and there is only one
 *   `__dirname` — the bundle's — so jsdom looks for its default stylesheet
 *   beside the bundle and throws `ENOENT`, MDX renderability fails, and every
 *   generated Page with a diagram is scored as invalid. The benchmark then
 *   measures the bundler rather than the Agent, which is the one failure mode
 *   an eval harness must never have.
 *
 * Unlike the published MCP bundle (ADR-0020) this artifact never ships, so
 * depending on the repository's own `node_modules` at runtime is free.
 *
 * Run via pnpm bench, bench:seed, bench:trace, bench:retrieval, bench:impact,
 * bench:review, bench:dependencies, bench:analyze-routing,
 * bench:analyze-ask-default and categorize.
 */

import { build } from "esbuild";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

await build({
  entryPoints: [
    join(root, "scripts", "bench.ts"),
    join(root, "scripts", "bench-seed.ts"),
    join(root, "scripts", "bench-trace.ts"),
    join(root, "scripts", "bench-retrieval.ts"),
    join(root, "scripts", "bench-impact.ts"),
    join(root, "scripts", "bench-review.ts"),
    join(root, "scripts", "bench-dependencies.ts"),
    join(root, "scripts", "analyze-routing.ts"),
    join(root, "scripts", "analyze-ask-default.ts"),
    join(root, "scripts", "categorize-wiki.ts"),
  ],
  outdir: join(root, ".bench"),
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  // Everything in node_modules stays a runtime import — see the header.
  packages: "external",
  sourcemap: "inline",
  logLevel: "warning",
  // `@/…` is the repository's own alias; esbuild has no tsconfig-paths pass.
  alias: { "@": join(root, "src") },
});
