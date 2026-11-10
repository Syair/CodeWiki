/**
 * Measure external-dependency detection, with no Agent call
 * (bench/experiments/dependency-detector.md).
 *
 *   pnpm bench:dependencies --repo PATH   detect in one checkout; no gold, no score
 *   pnpm bench:dependencies               score every case in bench/dependency-cases.yaml
 *   pnpm bench:dependencies --case ID     score one case, with its full detection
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
import { mkdir, readFile, writeFile } from "node:fs/promises";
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
import { detectDependencies, type DependencyDetection } from "@/lib/code/dependencies/detect";
import { DEPENDENCY_KINDS, vendorOf } from "@/lib/code/dependencies/known-dependencies";
import { loadModuleResolutionConfig, readImportSourceFile } from "@/lib/code/graph/imports";
import { createSystemGit } from "@/lib/git";

const execFile = promisify(execFileCb);
const CASES_FILE = join("bench", "dependency-cases.yaml");
const CHECKOUTS = join("bench", "local", "dependency-repos");
const OUTPUT = join("bench", "local", "dependencies");

async function detectIn(root: string): Promise<{ detection: DependencyDetection; ms: number }> {
  const listed = await createSystemGit().listFiles(root);
  if (!listed.ok) throw new Error(`git could not list the files of ${root}`);
  const started = performance.now();
  const detection = await detectDependencies({
    files: listed.value,
    read: (path) => readImportSourceFile(join(root, path)),
    resolution: await loadModuleResolutionConfig(root),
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

async function dryRun(root: string): Promise<number> {
  const { detection, ms } = await detectIn(root);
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

async function evaluate(only: string[]): Promise<number> {
  const parsed = dependencyCasesSchema.parse(parseYaml(await readFile(CASES_FILE, "utf8")));
  if (!parsed.criteria) {
    throw new Error(
      `${CASES_FILE} registers no pass criteria. Write \`criteria\` before the first scored run; ` +
        `use --repo PATH to look at a repository without scoring it.`,
    );
  }
  const cases = only.length ? parsed.cases.filter((c) => only.includes(c.id)) : parsed.cases;
  if (!cases.length) throw new Error(`${CASES_FILE} has no case to score`);

  const scores: DependencyScore[] = [];
  const results: unknown[] = [];
  for (const benchCase of cases) {
    const root = await checkoutOf(benchCase);
    const { detection, ms } = await detectIn(root);
    const score = scoreDetection(
      detection.dependencies.map(({ identity }) => ({ id: identity.id, kind: identity.kind })),
      benchCase.gold,
      vendorOf,
    );
    scores.push(score);
    results.push({ id: benchCase.id, sha: benchCase.sha, ms, score, coverage: tableCoverage(detection) });
    console.log(`\n${benchCase.id}  [${benchCase.languages.join(", ")}]  ${benchCase.sha.slice(0, 12)}  ${ms.toFixed(0)} ms`);
    console.log(`  right:  ${ids(score.truePositives)}`);
    console.log(`  wrong:  ${ids(score.falsePositives)}`);
    console.log(`  missed: ${ids(score.falseNegatives)}`);
    if (score.vendorOnly.length) console.log(`  vendor only: ${score.vendorOnly.join(", ")}`);
    printDetection(detection);
    if (only.length) console.log(JSON.stringify(detection, null, 2));
  }

  const pooled = poolDependencyScores(scores);
  console.log(`\n${cases.length} cases · precision ${shown(pooled.precision)} · recall ${shown(pooled.recall)}`);
  for (const kind of DEPENDENCY_KINDS) {
    const { tp, fp, fn } = pooled.byKind[kind];
    console.log(`  ${kind.padEnd(9)} right ${tp} · wrong ${fp} · missed ${fn}`);
  }
  const pass = meetsCriteria(pooled, parsed.criteria);
  console.log(
    `criteria (registered ${parsed.criteria.registered}): precision ≥ ${parsed.criteria.precision}, ` +
      `recall ≥ ${parsed.criteria.recall} → ${pass ? "PASS" : "FAIL"}`,
  );
  // A subset says nothing about the criteria, which were registered for the whole set.
  if (only.length) console.log("  (scored a subset: not a verdict)");
  await mkdir(OUTPUT, { recursive: true });
  await writeFile(join(OUTPUT, "eval.json"), `${JSON.stringify({ criteria: parsed.criteria, pooled, results }, null, 2)}\n`);
  return pass || only.length ? 0 : 1;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const repoAt = argv.indexOf("--repo");
  if (repoAt !== -1) {
    const path = argv[repoAt + 1];
    if (!path) throw new Error("--repo expects a path");
    return dryRun(resolve(path));
  }
  const only: string[] = [];
  for (let i = 0; i < argv.length; i += 1) if (argv[i] === "--case") only.push(argv[++i]);
  return evaluate(only);
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? `error: ${err.message}` : err);
    process.exit(1);
  },
);
