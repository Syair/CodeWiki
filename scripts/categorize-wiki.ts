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
 * Needs a coding agent on PATH (claude / codex) — the grouping is agent-drawn —
 * and the target to be a git repo (for the generated_at_sha stamp).
 */

import { join } from "node:path";
import { resolveAgent } from "@/lib/agents";
import { systemGit } from "@/lib/git";
import { ensureRoles, writeRoutingMap } from "@/lib/wiki/routing-map";
import { rebalanceCategories } from "@/lib/wiki/category-service";

async function main() {
  const cwd = process.cwd();
  const wikiDir = process.argv[2] ?? join(cwd, ".codewiki");

  const resolved = await resolveAgent();
  if (!resolved.ok) {
    console.error(`No coding agent available: ${resolved.message}`);
    process.exit(1);
  }
  const sha = await systemGit.headSha(cwd);
  if (!sha) {
    console.error(`${cwd} is not a git repo (need a HEAD sha to stamp).`);
    process.exit(1);
  }

  console.log(`Stamping explicit roles in ${wikiDir} …`);
  const stamped = await ensureRoles(wikiDir);
  console.log(`  role:area stamped on ${stamped.length} overview page(s).`);

  console.log(`Categorizing with ${resolved.agent.id} …`);
  const res = await rebalanceCategories({
    wikiDir,
    agent: resolved.agent,
    sha,
    cwd,
    onChunk: (s) => process.stdout.write(s),
  });

  if (!res.ok) {
    console.error(`\nCategorization failed: ${res.error}`);
    process.exit(1);
  }
  if (res.status === "skipped-small") {
    console.log(`\nSkipped — ${res.pageCount} top-level page(s), at or below the size gate. Nothing to do.`);
    return;
  }
  await writeRoutingMap(wikiDir);
  console.log(
    `\nDone. created ${res.created.length}, reused ${res.reused.length}, dissolved ${res.dissolved.length}.`,
  );
  console.log("Review the git diff of .codewiki/ before committing.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
