/**
 * The gold seeder's store (COD-205, `scripts/bench-seed.ts`): one file per
 * seeder under `bench/seeds/<caseId>/`, accumulated across runs, and the
 * merged triage block an annotator reads.
 */

import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import type { BenchCase } from "./types";

/**
 * A seeder is identified by its whole configuration, not by its Agent id.
 *
 * "claude at its default model" is not a fact anyone can check three months
 * later — the default moves, and a top-up seed would then come from a different
 * model with nothing recording the change. This is the same silent-drift hazard
 * the run fingerprint exists to close, applied to the gold's own provenance.
 */
export type Seeder = {
  key: string;
  agentId: string;
  model: string | null;
  effort: string | null;
  /** CLI version string, when the transport has one. */
  version: string | null;
  runs: number;
};

/**
 * One seeder's contribution, in its own file.
 *
 * Not one shared file per case: two seeders run concurrently (claude and codex
 * have separate rate limits, so running them together halves the wall time) and
 * a shared read-modify-write silently loses whichever finishes first. Splitting
 * by seeder removes the shared mutable state instead of guarding it, and leaves
 * each Agent's contribution independently inspectable.
 */
export type Seed = {
  caseId: string;
  workflow: string;
  seeder: Seeder;
  /** key → runs of *this* seeder that produced it. */
  counts: Record<string, number>;
};

export function seederKey(agentId: string, model: string | null, effort: string | null): string {
  return [agentId, model ?? "default", effort ?? "default"].join("/");
}

/** The seeder key as a filename — the separator is not path-safe. */
export function seedFileName(key: string): string {
  return `${key.replace(/\//g, "__")}.json`;
}

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";

/**
 * This seeder's earlier contribution, or an empty one when it has none. Only
 * a missing file means "new": an unreadable or half-written one still holds
 * every earlier run's counts, and the caller rewrites the file after each run,
 * so treating it as empty would destroy them without a word.
 */
export async function loadSeed(path: string, benchCase: BenchCase, seeder: Seeder): Promise<Seed> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if (isMissing(err)) return { caseId: benchCase.id, workflow: benchCase.workflow, seeder, counts: {} };
    throw err;
  }
  try {
    return JSON.parse(text) as Seed;
  } catch (err) {
    throw new Error(`${path} is not a readable seed (${(err as Error).message}); fix or remove it before seeding again`);
  }
}

/** Every seeder's file for one case, for the merged view. */
export async function loadAllSeeds(dir: string): Promise<Seed[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    if (isMissing(err)) return [];
    throw err;
  }
  const seeds: Seed[] = [];
  for (const name of names.filter((n) => n.endsWith(".json")).sort()) {
    try {
      seeds.push(JSON.parse(await readFile(join(dir, name), "utf8")) as Seed);
    } catch {
      // A half-written file from a killed run must not hide the others.
    }
  }
  return seeds;
}

export function merge(seed: Seed, keys: readonly string[]): void {
  for (const key of keys) seed.counts[key] = (seed.counts[key] ?? 0) + 1;
}

/** Render every seeder's contribution as one YAML block to triage. */
export function renderSeeds(seeds: readonly Seed[]): string {
  const ordered = [...seeds].sort((a, b) =>
    a.seeder.key < b.seeder.key ? -1 : a.seeder.key > b.seeder.key ? 1 : 0,
  );
  const totals = new Map<string, number>();
  for (const seed of ordered) {
    for (const [key, n] of Object.entries(seed.counts)) {
      totals.set(key, (totals.get(key) ?? 0) + n);
    }
  }

  const workflow = ordered[0]?.workflow ?? "";
  const keys = [...totals.keys()].sort(
    (a, b) => (totals.get(b) ?? 0) - (totals.get(a) ?? 0) || (a < b ? -1 : 1),
  );

  const lines = [
    `# ${ordered[0]?.caseId ?? ""} (${workflow}) — seeded from ` +
      ordered.map((s) => `${s.seeder.key}×${s.seeder.runs}`).join(" "),
    "#",
    "# Triage each into the manifest as required / acceptable, or drop it.",
    "# Counts are a hint, never the decision: a symbol every seeding Agent",
    "# missed has a count of zero and never appears below at all.",
    "",
  ];

  for (const key of keys) {
    const counts = ordered
      .filter((s) => s.counts[key])
      .map((s) => `${s.seeder.agentId} ${s.counts[key]}/${s.seeder.runs}`)
      .join(", ");

    if (workflow === "flow") {
      const [path, symbol] = key.split("::");
      lines.push(`  - { path: ${path}, symbol: ${symbol} }   # ${counts}`);
    } else {
      lines.push(`  - ${key}   # ${counts}`);
    }
  }

  return lines.join("\n");
}
