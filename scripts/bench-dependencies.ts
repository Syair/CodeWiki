/**
 * Measure external-dependency detection
 * (bench/experiments/dependency-detector.md, and the second study in
 * bench/experiments/dependency-naming/).
 *
 *   pnpm bench:dependencies --repo PATH   detect in one checkout; no gold, no score
 *   pnpm bench:dependencies               score every case in bench/dependency-cases.yaml
 *   pnpm bench:dependencies --case ID     score one case, with its full detection
 *
 *   --cases FILE    another cases file (the second study's is bench/dependency-naming-cases.yaml)
 *   --arm ARM       table (default; no Agent call), packages, or hosts: an Agent
 *                   names the packages outside the table, and with `hosts` also
 *                   the hosts of URL literals. The Agent sees names only.
 *   --runs N        repeat an Agent arm N times; the verdict needs every run to pass
 *   --agent ID --model ID --effort ID    the naming Agent (default: deepseek, effort high)
 *   --label NAME    the output folder under bench/local/dependencies/
 *   --hosts         with --repo: also list the hosts of URL literals
 *
 * A scored run reads each case from its own checkout under
 * bench/local/dependency-repos/<id>, at the case's pinned commit. The checkouts
 * are never committed, and this script never clones: it names the commands
 * instead, so fetching someone else's repository stays a deliberate step.
 *
 * A scored run refuses to start until the cases file registers its pass
 * criteria. Output goes to stdout and bench/local/dependencies/.
 */

import { execFile as execFileCb } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import process from "node:process";
import { promisify } from "node:util";
import { parse as parseYaml } from "yaml";

import {
  dependencyCasesSchema,
  meetsCriteria,
  poolDependencyScores,
  scoreDetection,
  type DependencyCase,
  type DependencyScore,
} from "@/lib/bench/dependency-eval";
import type { Agent } from "@/lib/agents/agent";
import { resolveAgent } from "@/lib/agents/resolve";
import {
  listDependencies,
  nameCandidates,
  nameCandidatesOf,
  NAMING_PROMPT_VERSION,
  type ListedDependency,
} from "@/lib/bench/dependency-naming";
import { detectDependencies, type DependencyDetection } from "@/lib/code/dependencies/detect";
import { DEPENDENCY_KINDS, vendorOf } from "@/lib/code/dependencies/known-dependencies";
import { loadModuleResolutionConfig, readImportSourceFile } from "@/lib/code/graph/imports";
import { createSystemGit } from "@/lib/git";

const execFile = promisify(execFileCb);
const DEFAULT_CASES_FILE = join("bench", "dependency-cases.yaml");
const ARMS = ["table", "packages", "hosts"] as const;
type Arm = (typeof ARMS)[number];
const CHECKOUTS = join("bench", "local", "dependency-repos");
const OUTPUT = join("bench", "local", "dependencies");

async function detectIn(
  root: string,
  hosts?: { own: readonly string[] },
): Promise<{ detection: DependencyDetection; ms: number }> {
  const listed = await createSystemGit().listFiles(root);
  if (!listed.ok) throw new Error(`git could not list the files of ${root}`);
  const started = performance.now();
  const detection = await detectDependencies({
    files: listed.value,
    read: (path) => readImportSourceFile(join(root, path)),
    resolution: await loadModuleResolutionConfig(root),
    ...(hosts ? { hosts } : {}),
  });
  return { detection, ms: performance.now() - started };
}

/** Distinct packages the table named, and distinct packages it did not. */
function tableCoverage(detection: DependencyDetection): { identified: number; unidentified: number } {
  const identified = new Set(
    detection.dependencies.flatMap(({ evidence }) => evidence.map((e) => `${e.ecosystem}\0${e.package}`)),
  );
  return { identified: identified.size, unidentified: detection.unidentified.length };
}

function printDetection(detection: DependencyDetection): void {
  for (const { identity, evidence } of detection.dependencies) {
    const manifests = evidence.filter((e) => e.source === "manifest");
    const references = evidence.filter((e) => e.source === "reference");
    const devOnly = manifests.length > 0 && references.length === 0 && manifests.every((e) => e.dev);
    console.log(
      `  ${identity.id.padEnd(24)} ${identity.kind.padEnd(9)} ` +
        `${manifests.length} declared, ${references.length} importing files${devOnly ? "  (dev only)" : ""}`,
    );
  }
  if (!detection.dependencies.length) console.log("  no external dependency identified");
  const { identified, unidentified } = tableCoverage(detection);
  const total = identified + unidentified;
  console.log(
    `  packages: ${identified} in the table, ${unidentified} outside it` +
      (total ? ` (${((unidentified / total) * 100).toFixed(0)}% outside)` : ""),
  );
}

async function dryRun(root: string, hosts: boolean): Promise<number> {
  const { detection, ms } = await detectIn(root, hosts ? { own: [basename(root)] } : undefined);
  console.log(`${root}`);
  console.log(
    `  ${detection.scanned.manifests} manifests, ${detection.scanned.sources} source files, ${ms.toFixed(0)} ms`,
  );
  printDetection(detection);
  const runtime = detection.unidentified.filter((entry) => entry.evidence.some((e) => !e.dev));
  console.log(`  outside the table, not dev-only (${runtime.length}):`);
  for (const entry of runtime) {
    console.log(`    ${entry.ecosystem}:${entry.name}  (${entry.evidence.length} places)`);
  }
  if (detection.hosts) {
    console.log(`  hosts in URL literals (${detection.hosts.length}):`);
    for (const { host, evidence } of detection.hosts) {
      console.log(`    ${host}  (${evidence.length} places, first ${evidence[0].path}:${evidence[0].line})`);
    }
  }
  await mkdir(OUTPUT, { recursive: true });
  const out = join(OUTPUT, `${basename(root) || "repo"}.json`);
  await writeFile(out, `${JSON.stringify(detection, null, 2)}\n`);
  console.log(`  → ${out}`);
  return 0;
}

/** The case's checkout, or the commands that would create it. */
async function checkoutOf(benchCase: DependencyCase): Promise<string> {
  const root = join(CHECKOUTS, benchCase.id);
  const head = await execFile("git", ["rev-parse", "HEAD"], { cwd: root }).then(
    ({ stdout }) => stdout.trim(),
    () => null,
  );
  if (head === benchCase.sha) return root;
  throw new Error(
    `${benchCase.id}: ${head === null ? "no checkout" : `checkout is at ${head}`} in ${root}; expected ${benchCase.sha}.\n` +
      `  git clone ${benchCase.repository} ${root.replaceAll("\\", "/")}\n` +
      `  git -C ${root.replaceAll("\\", "/")} checkout --detach ${benchCase.sha}`,
  );
}

const ids = (entries: readonly { id: string }[]) => entries.map((entry) => entry.id).join(", ") || "—";
const shown = (value: number | null) => (value === null ? "—" : value.toFixed(2));

type Options = {
  casesFile: string;
  only: string[];
  arm: Arm;
  runs: number;
  agent: { agentId: string; model?: string; effort?: string };
  label: string;
};

/** The names a project goes by, for telling its own hosts from someone else's. */
function ownNames(benchCase: DependencyCase): string[] {
  const [owner, name] = new URL(benchCase.repository).pathname.split("/").filter(Boolean);
  return [benchCase.id, owner, name].filter(Boolean);
}

function printListed(listed: readonly ListedDependency[]): void {
  for (const { identity, via, names } of listed) {
    console.log(
      `  ${identity.id.padEnd(28)} ${identity.kind.padEnd(9)} ${via.join("+").padEnd(13)} ${names.slice(0, 4).join(", ")}`,
    );
  }
}

async function evaluateOnce(
  options: Options,
  cases: readonly DependencyCase[],
  agent: Agent | null,
  run: number,
) {
  const scores: DependencyScore[] = [];
  const results: unknown[] = [];
  const failures: string[] = [];
  for (const benchCase of cases) {
    const root = await checkoutOf(benchCase);
    const { detection, ms } = await detectIn(
      root,
      options.arm === "hosts" ? { own: ownNames(benchCase) } : undefined,
    );
    let detected: { id: string; kind: (typeof DEPENDENCY_KINDS)[number] }[];
    let listed: ListedDependency[] | null = null;
    let asked = 0;
    let namingMs = 0;
    if (agent) {
      const candidates = nameCandidatesOf(detection, { hosts: options.arm === "hosts" });
      asked = candidates.length;
      const started = performance.now();
      // An empty directory: the Agent has no repository to read, whatever it is told.
      const naming = await nameCandidates(agent, candidates, {
        cwd: await mkdtemp(join(tmpdir(), "codewiki-naming-")),
      });
      namingMs = performance.now() - started;
      failures.push(...naming.failures.map((failure) => `${benchCase.id}: ${failure}`));
      listed = listDependencies(detection, naming.namings);
      detected = listed.map(({ identity }) => ({ id: identity.id, kind: identity.kind }));
    } else {
      detected = detection.dependencies.map(({ identity }) => ({ id: identity.id, kind: identity.kind }));
    }
    const score = scoreDetection(detected, benchCase.gold, vendorOf);
    scores.push(score);
    results.push({
      id: benchCase.id,
      sha: benchCase.sha,
      ms,
      namingMs,
      asked,
      score,
      coverage: tableCoverage(detection),
      ...(listed ? { listed } : {}),
    });
    console.log(
      `\n${benchCase.id}  [${benchCase.languages.join(", ")}]  ${benchCase.sha.slice(0, 12)}  ${ms.toFixed(0)} ms` +
        (agent ? `  · ${asked} names asked, ${(namingMs / 1000).toFixed(0)} s` : ""),
    );
    console.log(`  right:  ${ids(score.truePositives)}`);
    console.log(`  wrong:  ${ids(score.falsePositives)}`);
    console.log(`  missed: ${ids(score.falseNegatives)}`);
    if (score.vendorOnly.length) console.log(`  vendor only: ${score.vendorOnly.join(", ")}`);
    if (listed) printListed(listed);
    else printDetection(detection);
    if (options.only.length && !agent) console.log(JSON.stringify(detection, null, 2));
  }
  const pooled = poolDependencyScores(scores);
  console.log(
    `\nrun ${run} · arm ${options.arm} · ${cases.length} cases · precision ${shown(pooled.precision)} · recall ${shown(pooled.recall)}` +
      ` · right ${pooled.tp} · wrong ${pooled.fp} · missed ${pooled.fn}`,
  );
  for (const kind of DEPENDENCY_KINDS) {
    const { tp, fp, fn } = pooled.byKind[kind];
    console.log(`  ${kind.padEnd(9)} right ${tp} · wrong ${fp} · missed ${fn}`);
  }
  for (const failure of failures) console.log(`  naming failed: ${failure}`);
  return { run, pooled, results, failures };
}

async function evaluate(options: Options): Promise<number> {
  const { casesFile, only } = options;
  const parsed = dependencyCasesSchema.parse(parseYaml(await readFile(casesFile, "utf8")));
  if (!parsed.criteria) {
    throw new Error(
      `${casesFile} registers no pass criteria. Write \`criteria\` before the first scored run; ` +
        `use --repo PATH to look at a repository without scoring it.`,
    );
  }
  const criteria = parsed.criteria;
  const cases = only.length ? parsed.cases.filter((c) => only.includes(c.id)) : parsed.cases;
  if (!cases.length) throw new Error(`${casesFile} has no case to score`);

  let agent: Agent | null = null;
  if (options.arm !== "table") {
    const resolved = await resolveAgent({ ...options.agent, policy: { capacityKey: process.cwd() } });
    if (!resolved.ok) throw new Error(`cannot resolve Agent "${options.agent.agentId}": ${resolved.message}`);
    agent = resolved.agent;
    console.log(
      `naming Agent: ${agent.id} · model ${agent.model ?? "default"} · effort ${agent.effort ?? "default"} · prompt v${NAMING_PROMPT_VERSION}`,
    );
  }

  const runs = [];
  // The table arm is deterministic: a second run would print the same thing.
  for (let run = 1; run <= (agent ? options.runs : 1); run += 1) {
    runs.push(await evaluateOnce(options, cases, agent, run));
  }
  const passes = runs.map(({ pooled }) => meetsCriteria(pooled, criteria));
  const pass = passes.every(Boolean);
  console.log(
    `\ncriteria (registered ${criteria.registered}): precision ≥ ${criteria.precision}, ` +
      `recall ≥ ${criteria.recall} → ${pass ? "PASS" : "FAIL"}` +
      (runs.length > 1 ? `  (${passes.filter(Boolean).length} of ${runs.length} runs pass; every run must)` : ""),
  );
  // A subset says nothing about the criteria, which were registered for the whole set.
  if (only.length) console.log("  (scored a subset: not a verdict)");
  const out = join(OUTPUT, options.label);
  await mkdir(out, { recursive: true });
  const file = join(out, `eval-${options.arm}.json`);
  await writeFile(
    file,
    `${JSON.stringify(
      {
        casesFile,
        arm: options.arm,
        criteria,
        agent: agent
          ? { id: agent.id, model: agent.model ?? null, effort: agent.effort ?? null, prompt: NAMING_PROMPT_VERSION }
          : null,
        pass,
        runs,
      },
      null,
      2,
    )}\n`,
  );
  console.log(`→ ${file}`);
  return pass || only.length ? 0 : 1;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const value = (flag: string): string | undefined => {
    const at = argv.indexOf(flag);
    if (at === -1) return undefined;
    if (!argv[at + 1]) throw new Error(`${flag} expects a value`);
    return argv[at + 1];
  };
  const repo = value("--repo");
  if (repo) return dryRun(resolve(repo), argv.includes("--hosts"));
  const only: string[] = [];
  for (let i = 0; i < argv.length; i += 1) if (argv[i] === "--case") only.push(argv[++i]);
  const arm = (value("--arm") ?? "table") as Arm;
  if (!ARMS.includes(arm)) throw new Error(`--arm expects one of: ${ARMS.join(", ")}`);
  const runs = Number(value("--runs") ?? 1);
  if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs expects a positive whole number");
  const casesFile = value("--cases") ?? DEFAULT_CASES_FILE;
  return evaluate({
    casesFile,
    only,
    arm,
    runs,
    agent: {
      agentId: value("--agent") ?? "deepseek",
      model: value("--model"),
      effort: value("--effort") ?? "high",
    },
    label: value("--label") ?? basename(casesFile).replace(/\.ya?ml$/, ""),
  });
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? `error: ${err.message}` : err);
    process.exit(1);
  },
);
