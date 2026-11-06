/**
 * Seeding gold candidates for hand annotation (COD-205).
 *
 *   pnpm bench:seed --case flow-agent-capacity-pool --agent claude --runs 3
 *   pnpm bench:seed --case flow-agent-capacity-pool --agent codex  --runs 3
 *
 * Runs a case through the *same* driver the benchmark uses and records what the
 * Agent cited, accumulating across agents and runs into
 * `bench/seeds/<caseId>.json`. Re-running merges rather than replaces, because
 * the agreed method is a **union** of several agents' attempts: any one agent's
 * blind spots are invisible when you review its output alone — you delete what
 * is wrong because it is on the screen, and never see what is missing.
 *
 * The Agent under test must not seed its own exam. `--agent deepseek` is
 * refused for that reason.
 *
 * This tool proposes; it never decides. Frequency is a triage hint, not a tier:
 * a symbol every candidate missed has a count of zero and may still be the most
 * `required` item on the page. The last step is a person reading the code.
 */

import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";

import type { Agent } from "@/lib/agents/agent";
import { resolveAgent } from "@/lib/agents/resolve";
import { withAnchor } from "@/lib/bench/anchor";
import { ManifestError, loadManifest } from "@/lib/bench/manifest";
import type { BenchCase } from "@/lib/bench/types";

import type { Invocation } from "./bench-drivers";
import { allKnownSecrets } from "@/lib/credentials/store";
import { driveCase, recordingAgent, writeTranscript } from "./bench-drivers";
import { FROZEN_ASK_CONFIGURATION } from "@/lib/wiki/ask-routing";

const SEEDS_DIR = join("bench", "seeds");
const DEFAULT_MANIFEST = join("bench", "manifest.yaml");

/** The Agent this benchmark exists to measure — excluded from its own gold. */
const AGENT_UNDER_TEST = FROZEN_ASK_CONFIGURATION.agentId;

type Args = {
  caseId: string;
  /** Empty under --show, which runs nothing. */
  agentId: string;
  model: string | undefined;
  effort: string | undefined;
  runs: number;
  manifest: string;
  show: boolean;
};

class UsageError extends Error {}

const USAGE = `
codewiki bench:seed — collect gold candidates for one case

  pnpm bench:seed --case <id> --agent <claude|codex>
                  [--model M] [--effort E] [--runs N] [--manifest PATH]
  pnpm bench:seed --case <id> --show      # re-print the triage block, run nothing

Pin --model and --effort: gold wants the most thorough configuration available,
and "whatever the CLI defaults to" is not a fact anyone can check later.

Run this once per seeding Agent; results accumulate into bench/seeds/<case>.json.
"${AGENT_UNDER_TEST}" is refused: the Agent under test does not set its own exam.
`.trim();

function parseArgs(argv: readonly string[]): Args {
  const args: Args = {
    caseId: "",
    agentId: "",
    model: undefined,
    effort: undefined,
    runs: 3,
    manifest: DEFAULT_MANIFEST,
    show: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    const need = () => {
      if (value === undefined || value.startsWith("--")) {
        throw new UsageError(`${flag} needs a value`);
      }
      i += 1;
      return value;
    };

    switch (flag) {
      case "--case":
        args.caseId = need();
        break;
      case "--agent":
        args.agentId = need();
        break;
      case "--model":
        args.model = need();
        break;
      case "--effort":
        args.effort = need();
        break;
      case "--runs": {
        const n = Number(need());
        if (!Number.isInteger(n) || n < 1) throw new UsageError("--runs must be a positive integer");
        args.runs = n;
        break;
      }
      case "--manifest":
        args.manifest = need();
        break;
      case "--show":
        args.show = true;
        break;
      case "--help":
      case "-h":
        throw new UsageError("");
      default:
        throw new UsageError(`unknown flag "${flag}"`);
    }
  }

  if (!args.caseId) throw new UsageError("--case is required");
  if (args.show) return args;
  if (!args.agentId) throw new UsageError("--agent is required");
  if (args.agentId === AGENT_UNDER_TEST) {
    throw new UsageError(
      `--agent ${AGENT_UNDER_TEST} is refused: seeding gold from the Agent under test ` +
        "gives it home-field advantage on its own blind spots",
    );
  }
  return args;
}

/**
 * A seeder is identified by its whole configuration, not by its Agent id.
 *
 * "claude at its default model" is not a fact anyone can check three months
 * later — the default moves, and a top-up seed would then come from a different
 * model with nothing recording the change. This is the same silent-drift hazard
 * the run fingerprint exists to close, applied to the gold's own provenance.
 */
type Seeder = {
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
type Seed = {
  caseId: string;
  workflow: string;
  seeder: Seeder;
  /** key → runs of *this* seeder that produced it. */
  counts: Record<string, number>;
};

function seederKey(agentId: string, model: string | null, effort: string | null): string {
  return [agentId, model ?? "default", effort ?? "default"].join("/");
}

/** The seeder key as a filename — the separator is not path-safe. */
function seedFileName(key: string): string {
  return `${key.replace(/\//g, "__")}.json`;
}

async function loadSeed(path: string, benchCase: BenchCase, seeder: Seeder): Promise<Seed> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as Seed;
  } catch {
    return { caseId: benchCase.id, workflow: benchCase.workflow, seeder, counts: {} };
  }
}

/** Every seeder's file for one case, for the merged view. */
async function loadAllSeeds(dir: string): Promise<Seed[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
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

/** What one run cited, as comparable keys. */
function candidateKeys(result: Awaited<ReturnType<typeof driveCase>>): string[] {
  if (result.workflow === "qa") {
    return result.output ? [...new Set(result.output.pages)] : [];
  }
  // Diff gold is hand-annotated (the seeder refuses diff cases above).
  if (result.workflow === "diff") return [];
  return [...new Set(result.output.references.map((r) => `${r.path}::${r.symbol}`))];
}

function merge(seed: Seed, keys: readonly string[]): void {
  for (const key of keys) seed.counts[key] = (seed.counts[key] ?? 0) + 1;
}

/** Render every seeder's contribution as one YAML block to triage. */
function renderSeeds(seeds: readonly Seed[]): string {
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

async function seedRun(input: {
  benchCase: BenchCase;
  agent: Agent;
  repoRoot: string;
  anchorSha: string;
  runId: string;
  index: number;
}): Promise<string[]> {
  const invocations: Invocation[] = [];
  const agent = recordingAgent(input.agent, (inv) => invocations.push(inv));

  try {
    const result = await withAnchor(input.repoRoot, input.anchorSha, (anchor) =>
      driveCase(input.benchCase, agent, anchor),
    );
    return candidateKeys(result);
  } catch (err) {
    console.error(`  ! run ${input.index + 1}: ${(err as Error).message}`);
    return [];
  } finally {
    await writeTranscript(
      input.repoRoot,
      input.runId,
      `${input.benchCase.id}-${input.index + 1}`,
      invocations,
      // A seed run always keeps its transcript: it is how a surprising candidate is traced back.
      await allKnownSecrets(),
    );
  }
}

async function main(): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    const message = (err as Error).message;
    if (message) console.error(`error: ${message}\n`);
    console.error(USAGE);
    return message ? 2 : 0;
  }

  const repoRoot = process.cwd();
  const manifest = await loadManifest(join(repoRoot, args.manifest)).catch((err: unknown) => {
    throw err instanceof ManifestError ? err : err;
  });

  const benchCase = manifest.cases.find((c) => c.id === args.caseId);
  if (!benchCase) {
    console.error(`error: no case "${args.caseId}" in ${args.manifest}`);
    return 1;
  }
  if (benchCase.workflow === "diff") {
    console.error(
      [
        "error: diff gold cannot be seeded.",
        "",
        "Deriving it from CodeWiki's own Reference matching would be circular —",
        "that matcher is the system under test. Annotate it by hand.",
      ].join("\n"),
    );
    return 1;
  }

  const seedDirEarly = join(repoRoot, SEEDS_DIR, benchCase.id);
  if (args.show) {
    const seeds = await loadAllSeeds(seedDirEarly);
    if (seeds.length === 0) {
      console.error(`error: nothing seeded yet for "${benchCase.id}"`);
      return 1;
    }
    console.log(renderSeeds(seeds));
    return 0;
  }

  const resolved = await resolveAgent({
    agentId: args.agentId,
    model: args.model,
    effort: args.effort,
    policy: { capacityKey: repoRoot },
  });
  if (!resolved.ok) {
    console.error(`error: cannot resolve Agent "${args.agentId}": ${resolved.message}`);
    return 1;
  }

  const agent = resolved.agent;
  const model = agent.model ?? null;
  const effort = agent.effort ?? null;
  const key = seederKey(agent.id, model, effort);

  if (!model || !effort) {
    console.warn(
      [
        `warning: seeding with ${key} — the CLI's own default, which is not a`,
        "recorded fact. Pass --model and --effort so a later top-up seed is",
        "provably the same configuration as this one.",
        "",
      ].join("\n"),
    );
  }

  const runId = `seed-${args.caseId}-${agent.id}-${randomBytes(2).toString("hex")}`;
  console.log(`seeding   ${benchCase.id} (${benchCase.workflow}) · ${key} × ${args.runs}\n`);

  const seedDir = seedDirEarly;
  const seedPath = join(seedDir, seedFileName(key));
  const seed = await loadSeed(seedPath, benchCase, {
    key,
    agentId: agent.id,
    model,
    effort,
    version: agent.version ?? null,
    runs: 0,
  });
  await mkdir(seedDir, { recursive: true });

  for (let index = 0; index < args.runs; index += 1) {
    const startedAt = Date.now();
    const keys = await seedRun({
      benchCase,
      agent: resolved.agent,
      repoRoot,
      anchorSha: manifest.anchor,
      runId,
      index,
    });
    seed.seeder.runs += 1;
    merge(seed, keys);
    // Persist per run: a seeding pass is many minutes long, and an interrupted
    // one should keep the runs it already paid for.
    await writeFile(seedPath, `${JSON.stringify(seed, null, 2)}\n`, "utf8");
    console.log(
      `  run ${index + 1}  ${keys.length} candidate(s)  ${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
    );
  }

  console.log(["", renderSeeds(await loadAllSeeds(seedDir)), "", `seed       ${seedDir}`].join("\n"));
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? `error: ${err.message}` : err);
    process.exit(1);
  },
);
