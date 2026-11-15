/**
 * Reading back a run's per-trial traces (COD-209), for `pnpm bench:trace`.
 */

import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import { TRACES_DIR } from "./serialize";
import { parseTrace, type TraceEvent } from "./trace";

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";

type RunTraces = {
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
