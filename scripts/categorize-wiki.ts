/**
 * One-shot migration/maintenance for the Category tier (ADR-0032).
 *
 * Stamps explicit roles on an existing wiki, then groups every root and current
 * direct Category child into
 * Categories (or rebalances an already-categorized wiki). Idempotent-ish: safe
 * to re-run — a persisting Category keeps its id. Structural, so review the diff
 * before committing.
 *
 *   pnpm categorize [wikiDir]      # defaults to ./.codewiki
 *
 * Bundled by scripts/build-bench.mjs rather than run under tsx: publishing a
 * Category Page reaches the MDX renderability gate, whose ESM-only
 * dependencies a tsx (CJS) run cannot load.
 *
 * Needs a coding agent on PATH (claude / codex) — the grouping is agent-drawn —
 * and the target to be a git repo (for the generated_at_sha stamp).
 */

import { join } from "node:path";
import { resolveAgent } from "@/lib/agents/resolve";
import { runCategorization } from "@/lib/wiki/categories/categorize-run";
import type { CallerAuthority } from "@/lib/wiki/publication/caller-authority";

const USAGE = "usage: pnpm categorize [wikiDir]   (defaults to ./.codewiki)";

async function main() {
  const cwd = process.cwd();
  const arg = process.argv[2];
  if (arg === "--help" || arg === "-h") {
    console.log(USAGE);
    return;
  }
  const wikiDir = arg ?? join(cwd, ".codewiki");

  const resolved = await resolveAgent({ policy: { capacityKey: cwd } });
  if (!resolved.ok) {
    console.error(`No coding agent available: ${resolved.message}`);
    process.exit(1);
  }
  console.log(`Categorizing ${wikiDir} with ${resolved.agent.id} …`);
  // The CLI holds a human's authority only on an interactive terminal; a CI
  // or piped run is Unattended, so its writes persist no detected policy and
  // it may create Categories but not rewrite an existing one in place: a
  // re-run over an existing tier is refused whole, writing nothing (ADR-0059,
  // "Unattended runs and the CLI").
  const authority: CallerAuthority =
    process.stdin.isTTY && process.stdout.isTTY ? "human" : "unattended";
  const run = await runCategorization({
    cwd,
    wikiDir,
    agent: resolved.agent,
    authority,
    onChunk: (s) => process.stdout.write(s),
  });
  if (!run.ok) {
    console.error(run.message);
    process.exit(1);
  }
  console.log(`  role:area stamped on ${run.stamped.length} overview page(s).`);

  const res = run.rebalance;
  if (!res.ok) {
    console.error(`\nCategorization failed: ${res.error}`);
    process.exit(1);
  }
  if (res.status === "skipped-small") {
    console.log(`\nSkipped — ${res.pageCount} top-level page(s), at or below the size gate. Nothing to do.`);
    return;
  }
  console.log(
    `\nDone. created ${res.created.length}, reused ${res.reused.length}, dissolved ${res.dissolved.length}.`,
  );
  console.log("Review the git diff of .codewiki/ before committing.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
