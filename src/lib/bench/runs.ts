/**
 * Reading back what a run wrote (COD-205, COD-209): its trial records and its
 * per-trial traces, for the analysis scripts and `pnpm bench:trace`.
 *
 * A run's records are looked for where a run writes them (`bench/results`,
 * `bench/local`) and where a finished study archived them
 * (`bench/experiments/<study>/<runId>`), so an archived run is analyzed in
 * place.
 */

import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import { BLESSED_RESULTS_DIR, LOCAL_RESULTS_DIR, TRACES_DIR } from "./serialize";
import { parseTrace, type TraceEvent } from "./trace";
import type { BenchTrial } from "./types";

/** Where finished studies keep their notes, manifests and archived runs. */
export const EXPERIMENTS_DIR = join("bench", "experiments");

const TRIALS_FILE = "trials.jsonl";

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";

async function directoriesIn(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch (err) {
    if (isMissing(err)) return [];
    throw err;
  }
}

/** The run's trial records, from the first place that holds them. */
export async function loadTrials(repoRoot: string, runId: string): Promise<BenchTrial[]> {
  const studies = await directoriesIn(join(repoRoot, EXPERIMENTS_DIR));
  const homes = [BLESSED_RESULTS_DIR, LOCAL_RESULTS_DIR, ...studies.map((s) => join(EXPERIMENTS_DIR, s))];
  for (const home of homes) {
    let text: string;
    try {
      text = await readFile(join(repoRoot, home, runId, TRIALS_FILE), "utf8");
    } catch (err) {
      if (isMissing(err)) continue;
      throw err;
    }
    return text
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as BenchTrial);
  }
  throw new Error(`no trials for run "${runId}" under ${homes.join(", ")}`);
}

export type RunTraces = {
  /** One event list per readable trial file, in file-name order. */
  trials: TraceEvent[][];
  /** Why lines or files were skipped, each prefixed with its file. */
  problems: string[];
};

/** The run's per-trial traces, or null when it left none (traces are local and pruned). */
export async function loadTraces(repoRoot: string, runId: string): Promise<RunTraces | null> {
  const dir = join(repoRoot, TRACES_DIR, runId);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
  const trials: TraceEvent[][] = [];
  const problems: string[] = [];
  for (const file of names.filter((name) => name.endsWith(".jsonl")).sort()) {
    const parsed = parseTrace(await readFile(join(dir, file), "utf8"));
    problems.push(...parsed.problems.map((problem) => `${file}: ${problem}`));
    if (parsed.events.length) trials.push(parsed.events);
  }
  return { trials, problems };
}
