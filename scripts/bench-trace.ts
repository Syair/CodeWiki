/**
 * Inspect benchmark traces (COD-209).
 *
 *   pnpm bench:trace                  list the traced runs, newest first
 *   pnpm bench:trace <runId>          one block per trial
 *   pnpm bench:trace <runA> <runB>    the two runs, case by case
 *
 * Reads only `bench/traces/`, which holds no prompt, source, or provider prose,
 * so its output is safe to paste into an issue.
 */

import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";

import { TRACES_DIR } from "@/lib/bench/serialize";
import type { TrialTraceSummary } from "@/lib/bench/trace";
import {
  compareRuns,
  parseTrace,
  renderComparison,
  renderRunTrace,
  summarizeTrial,
} from "@/lib/bench/trace";

async function loadRun(
  repoRoot: string,
  runId: string,
): Promise<{ trials: TrialTraceSummary[]; problems: string[] }> {
  const dir = join(repoRoot, TRACES_DIR, runId);
  const files = (await readdir(dir)).filter((name) => name.endsWith(".jsonl")).sort();
  const trials: TrialTraceSummary[] = [];
  const problems: string[] = [];
  for (const file of files) {
    const parsed = parseTrace(await readFile(join(dir, file), "utf8"));
    problems.push(...parsed.problems.map((problem) => `${file}: ${problem}`));
    if (parsed.events.length) trials.push(summarizeTrial(parsed.events));
  }
  trials.sort((a, b) => a.caseId.localeCompare(b.caseId) || a.trialIndex - b.trialIndex);
  return { trials, problems };
}

async function listRuns(repoRoot: string): Promise<string[]> {
  const root = join(repoRoot, TRACES_DIR);
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const runs = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => ({
        name: entry.name,
        mtimeMs: (await stat(join(root, entry.name))).mtimeMs,
      })),
  );
  return runs.sort((a, b) => b.mtimeMs - a.mtimeMs).map((run) => run.name);
}

function warn(problems: readonly string[]): void {
  for (const problem of problems) console.warn(`warning: ${problem}`);
}

async function main(): Promise<number> {
  const repoRoot = process.cwd();
  const runIds = process.argv.slice(2);

  if (runIds.length === 0) {
    const runs = await listRuns(repoRoot);
    if (!runs.length) {
      console.log(`no traces under ${TRACES_DIR} — run pnpm bench first`);
      return 0;
    }
    console.log(runs.join("\n"));
    return 0;
  }
  if (runIds.length > 2 || runIds.some((id) => id.startsWith("-"))) {
    console.error("usage: pnpm bench:trace [runId [otherRunId]]");
    return 2;
  }

  const loaded = [];
  for (const runId of runIds) {
    try {
      loaded.push(await loadRun(repoRoot, runId));
    } catch {
      console.error(`error: no trace for run "${runId}" under ${TRACES_DIR}`);
      return 1;
    }
  }
  loaded.forEach((run) => warn(run.problems));

  if (loaded.length === 1) {
    console.log(renderRunTrace(runIds[0], loaded[0].trials));
  } else {
    console.log(
      renderComparison(runIds[0], runIds[1], compareRuns(loaded[0].trials, loaded[1].trials)),
    );
  }
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? `error: ${err.message}` : err);
    process.exit(1);
  },
);
