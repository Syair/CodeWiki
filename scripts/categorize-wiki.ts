/**
 * One-shot migration/maintenance for the Category tier (ADR-0032).
 *
 * Stamps explicit roles on an existing wiki, then groups every root and current
 * direct Category child into
 * Categories (or rebalances an already-categorized wiki). Idempotent-ish: safe
 * to re-run — a persisting Category keeps its id. Structural, so review the diff
 * before committing.
 *
 *   pnpm categorize [--source DIR] [--wiki DIR] [--unattended]
 *   pnpm categorize [wikiDir]      # the --wiki of older invocations
 *
 * Bundled by scripts/build-bench.mjs rather than run under tsx: publishing a
 * Category Page reaches the MDX renderability gate, whose ESM-only
 * dependencies a tsx (CJS) run cannot load.
 *
 * Needs a coding agent on PATH (claude / codex) — the grouping is agent-drawn —
 * and the target to be a git repo (for the generated_at_sha stamp).
 *
 * A human-capable write entry point like the headless CLI, so it takes the
 * CLI's WikiTarget (the agent adapter: `--source`/`--wiki` or
 * CODEWIKI_TARGET/CODEWIKI_WIKI_DIR) and the CLI's authority rule
 * (`cliAuthority`: an interactive stdin without `--unattended`, which
 * `CODEWIKI_AUTHORITY=unattended` takes away) rather than rules of its own.
 * Unattended, it may create Categories but not rewrite an existing one in
 * place: a re-run over an existing tier is refused whole, writing nothing
 * (ADR-0059, "Unattended runs and the CLI").
 */

import { resolveAgent } from "@/lib/agents/resolve";
import { runCategorization } from "@/lib/wiki/categories/categorize-run";
import { booleanFlag, parseArgs } from "@/cli/args";
import { cliAuthority } from "@/cli/authority";
import { CliError, EXIT, processIo } from "@/cli/io";
import { resolveCliTarget, TARGET_FLAGS } from "@/cli/target";

const USAGE =
  "usage: pnpm categorize [--source DIR] [--wiki DIR] [--unattended]   (or: pnpm categorize [wikiDir])";

async function main() {
  const io = processIo();
  const args = parseArgs(process.argv.slice(2), {
    ...TARGET_FLAGS,
    unattended: "boolean",
    help: "boolean",
  });
  if (booleanFlag(args, "help")) {
    console.log(USAGE);
    return;
  }
  const [legacyWikiDir, ...extra] = args.positionals;
  if (extra.length > 0 || (legacyWikiDir !== undefined && "wiki" in args.flags)) {
    throw new CliError(USAGE, EXIT.usage);
  }
  if (legacyWikiDir !== undefined) args.flags.wiki = legacyWikiDir;
  const target = await resolveCliTarget(args, io);
  const authority = cliAuthority(io, { unattended: booleanFlag(args, "unattended") });

  const resolved = await resolveAgent({ policy: { capacityKey: target.cwd } });
  if (!resolved.ok) {
    console.error(`No coding agent available: ${resolved.message}`);
    process.exit(1);
  }
  console.log(`Categorizing ${target.wikiDir} with ${resolved.agent.id} …`);
  const run = await runCategorization({
    cwd: target.cwd,
    wikiDir: target.wikiDir,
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
  console.log(`Review the diff of ${target.wikiDir} before committing.`);
}

main().catch((err) => {
  if (err instanceof CliError) {
    console.error(err.message);
    process.exit(err.exitCode);
  }
  console.error(err);
  process.exit(1);
});
