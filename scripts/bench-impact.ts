/**
 * Replay diff-refresh impact analysis (COD-210), with no Agent call.
 *
 *   pnpm bench:impact                 evaluate every case in bench/impact-cases.yaml
 *   pnpm bench:impact --explore N     dry-run the last N commits touching src/, no gold
 *   pnpm bench:impact --case ID       one case, with its full dry-run plan
 *   pnpm bench:impact --repeat N      plan every case N times; plan identity must hold
 *
 * Each case checks out `after` with the wiki as it stood at `before`, which is
 * the benchmark's diff anchor. It then plans the refresh under each policy
 * (`file`, `symbol`, `expanded`) and scores the selection against the case's
 * hand-annotated gold: Pages that must be refreshed, and Pages that cite a
 * changed file but stay true. Output goes to stdout and bench/local/.
 */

import { execFile as execFileCb } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { promisify } from "node:util";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

import { withDiffAnchor } from "@/lib/bench/anchor";
import { impactPlanSummary, planImpact, type ImpactMode, type ImpactPlan, type ImpactPolicy } from "@/lib/drift/impact";
import { gatherImpactInput } from "@/lib/drift/impact-io";
import { TRUNK_REMOTE_ENV } from "@/lib/git";

const execFile = promisify(execFileCb);
/**
 * The policies compared: the three modes; `symbol` revalidating noise;
 * `expanded` with closure propagation at one and two hops; and those two
 * listing their dependency Pages for review instead of refreshing them.
 */
const VARIANTS: { label: string; policy: Partial<ImpactPolicy> & { mode: ImpactMode } }[] = [
  { label: "file", policy: { mode: "file" } },
  { label: "symbol", policy: { mode: "symbol" } },
  { label: "symbol+revalidate", policy: { mode: "symbol", revalidateNoise: true } },
  { label: "expanded", policy: { mode: "expanded", propagation: "direct", depth: 1, dependencies: "refresh" } },
  { label: "expanded-closure", policy: { mode: "expanded", propagation: "closure", depth: 1, dependencies: "refresh" } },
  { label: "expanded-closure-2", policy: { mode: "expanded", propagation: "closure", depth: 2, dependencies: "refresh" } },
  { label: "closure-review", policy: { mode: "expanded", propagation: "closure", depth: 1, dependencies: "review" } },
  { label: "closure-2-review", policy: { mode: "expanded", propagation: "closure", depth: 2, dependencies: "review" } },
];
const CASES_FILE = join("bench", "impact-cases.yaml");

const caseSchema = z.object({
  id: z.string().min(1),
  before: z.string().regex(/^[0-9a-f]{7,40}$/),
  after: z.string().regex(/^[0-9a-f]{7,40}$/),
  covers: z.array(z.string()).min(1),
  note: z.string().min(1),
  gold: z.object({
    affected: z.array(z.string()),
    unaffected: z.array(z.string()),
  }),
});
const fileSchema = z.object({ version: z.literal(1), cases: z.array(caseSchema) });
type ImpactCase = z.infer<typeof caseSchema>;

type Labeled = { label: string; plan: ImpactPlan };

type Scored = {
  policy: string;
  selected: string[];
  falseNegatives: string[];
  falsePositives: string[];
  unlabeled: string[];
  revalidated: string[];
  /** Pages listed for review, and the gold-affected Pages neither refreshed nor listed. */
  reviewed: string[];
  unsurfaced: string[];
  recall: number;
  precision: number | null;
  agentCalls: number;
  inputTokens: number;
  fallback: string | null;
};

/**
 * Score one plan against gold. Only a refreshed Page counts toward recall:
 * a revalidated or reviewed Page that gold says is affected is a false
 * negative. `unsurfaced` is the stricter miss, a Page the plan did not even
 * put in front of a person.
 */
export function scorePlan(label: string, plan: ImpactPlan, gold: ImpactCase["gold"]): Scored {
  const selected = plan.selected.map((page) => page.slug);
  const reviewed = plan.review.map((page) => page.slug);
  const chosen = new Set(selected);
  const surfaced = new Set([...selected, ...reviewed]);
  const affected = new Set(gold.affected);
  const unaffected = new Set(gold.unaffected);
  const truePositives = selected.filter((slug) => affected.has(slug));
  const falsePositives = selected.filter((slug) => unaffected.has(slug));
  const labeled = truePositives.length + falsePositives.length;
  return {
    policy: label,
    selected,
    falseNegatives: gold.affected.filter((slug) => !chosen.has(slug)),
    falsePositives,
    unlabeled: [...selected, ...reviewed].filter((slug) => !affected.has(slug) && !unaffected.has(slug)),
    revalidated: plan.revalidate.map((page) => page.slug),
    reviewed,
    unsurfaced: gold.affected.filter((slug) => !surfaced.has(slug)),
    recall: gold.affected.length ? truePositives.length / gold.affected.length : 1,
    precision: labeled ? truePositives.length / labeled : null,
    agentCalls: plan.estimate.agentCalls,
    inputTokens: plan.estimate.inputTokens,
    fallback: plan.fallback,
  };
}

async function plans(repoRoot: string, before: string, after: string): Promise<{ plans: Labeled[]; ms: number }> {
  return withDiffAnchor(repoRoot, before, after, async (anchor) => {
    const previous = process.env[TRUNK_REMOTE_ENV];
    process.env[TRUNK_REMOTE_ENV] = anchor.trunkRemote;
    try {
      const started = performance.now();
      const input = await gatherImpactInput({ root: anchor.root, wikiDir: anchor.wikiDir, before, after });
      const out = VARIANTS.map(({ label, policy }) => ({
        label,
        plan: planImpact({ revision: { before, after }, ...input, policy }),
      }));
      return { plans: out, ms: performance.now() - started };
    } finally {
      if (previous === undefined) delete process.env[TRUNK_REMOTE_ENV];
      else process.env[TRUNK_REMOTE_ENV] = previous;
    }
  });
}

function line({ label, plan }: Labeled): string {
  const reasons = plan.selected.map((p) => `${p.slug}(${p.reason}${p.noise ? " noise" : ""}${p.confidence < 1 ? ` ${p.confidence}` : ""})`);
  const revalidated = plan.revalidate.length ? ` · revalidate ${plan.revalidate.map((p) => p.slug).join(", ")}` : "";
  return `${label.padEnd(20)} ${plan.selected.length} selected${plan.fallback ? ` [fallback ${plan.fallback}]` : ""}: ${reasons.join(", ") || "—"}${revalidated}`;
}

/**
 * Candidate selection for annotation: every commit among the last `count`
 * touching src/ with at most `maxFiles` changed files, reduced to what a case
 * would exercise. Written to bench/local/impact-scan.json, never committed.
 */
async function scan(repoRoot: string, count: number, maxFiles: number): Promise<void> {
  const { stdout } = await execFile(
    "git",
    ["log", "--no-merges", "--format=%h %p", "-n", String(count), "HEAD", "--", "src/"],
    { cwd: repoRoot },
  );
  const rows: unknown[] = [];
  for (const row of stdout.trim().split("\n")) {
    const [after, before, extra] = row.split(" ");
    if (!before || extra) continue;
    const names = (await execFile("git", ["diff", "--name-only", before, after], { cwd: repoRoot })).stdout
      .split("\n")
      .filter((path) => path && !path.startsWith(".codewiki/"));
    if (names.length > maxFiles) continue;
    try {
      const { plans: out } = await plans(repoRoot, before, after);
      const byLabel = Object.fromEntries(out.map(({ label, plan }) => [label, plan]));
      const expanded = byLabel.expanded;
      const subject = (await execFile("git", ["log", "-1", "--format=%s", after], { cwd: repoRoot })).stdout.trim();
      rows.push({
        before,
        after,
        subject,
        files: names,
        unsupported: expanded.changed.unsupported,
        counts: Object.fromEntries(out.map(({ label, plan }) => [label, plan.selected.length])),
        broken: expanded.selected.filter((p) => p.reason === "direct-broken").map((p) => p.slug),
        dependency: expanded.selected.filter((p) => p.reason === "dependency").map((p) => p.slug),
        noise: expanded.selected.filter((p) => p.noise).map((p) => p.slug),
        fresh: expanded.excluded.filter((p) => p.reason === "direct-fresh").map((p) => p.slug),
        fallback: expanded.fallback,
      });
      process.stdout.write(".");
    } catch (err) {
      rows.push({ before, after, error: (err as Error).message });
    }
  }
  const outDir = join(repoRoot, "bench", "local");
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "impact-scan.json"), `${JSON.stringify(rows, null, 2)}\n`);
  console.log(`\n${rows.length} commits → bench/local/impact-scan.json`);
}

/**
 * Annotation input for revision pairs: what changed, and every Page any policy
 * selected, excluded or would revalidate, as one alphabetical candidate list
 * an annotator can label without seeing which policy chose what. The plans
 * stay alongside for the record. Written to bench/local/impact-dump.json.
 */
async function dump(repoRoot: string, pairs: string[]): Promise<void> {
  const rows: unknown[] = [];
  for (const pair of pairs) {
    const [before, after] = pair.split("..");
    const out = await withDiffAnchor(repoRoot, before, after, async (anchor) => {
      const previous = process.env[TRUNK_REMOTE_ENV];
      process.env[TRUNK_REMOTE_ENV] = anchor.trunkRemote;
      try {
        const input = await gatherImpactInput({ root: anchor.root, wikiDir: anchor.wikiDir, before, after });
        const labeled = VARIANTS.map(({ label, policy }) => ({
          label,
          plan: planImpact({ revision: { before, after }, ...input, policy }),
        }));
        return { input, labeled };
      } finally {
        if (previous === undefined) delete process.env[TRUNK_REMOTE_ENV];
        else process.env[TRUNK_REMOTE_ENV] = previous;
      }
    });
    const candidates = new Set<string>();
    for (const { plan } of out.labeled) {
      for (const page of [...plan.selected, ...plan.excluded, ...plan.revalidate]) candidates.add(page.slug);
    }
    const subject = (await execFile("git", ["log", "-1", "--format=%s", after], { cwd: repoRoot })).stdout.trim();
    rows.push({
      before,
      after,
      subject,
      changes: out.input.changes,
      candidates: [...candidates].sort(),
      plans: Object.fromEntries(
        out.labeled.map(({ label, plan }) => [
          label,
          {
            fallback: plan.fallback,
            selected: plan.selected.map((p) => ({ slug: p.slug, reason: p.reason, confidence: p.confidence, noise: p.noise ?? false })),
            excluded: plan.excluded.map((p) => ({ slug: p.slug, reason: p.reason, confidence: p.confidence })),
            revalidate: plan.revalidate.map((p) => p.slug),
            review: plan.review.map((p) => p.slug),
            uncertainty: plan.uncertainty,
          },
        ]),
      ),
    });
    process.stdout.write(".");
  }
  const outDir = join(repoRoot, "bench", "local");
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "impact-dump.json"), `${JSON.stringify(rows, null, 2)}\n`);
  console.log(`\n${rows.length} pairs → bench/local/impact-dump.json`);
}

async function explore(repoRoot: string, count: number): Promise<void> {
  const { stdout } = await execFile(
    "git",
    ["log", "--no-merges", "--format=%h %p", `-n`, String(count), "HEAD", "--", "src/"],
    { cwd: repoRoot },
  );
  for (const row of stdout.trim().split("\n")) {
    const [after, before] = row.split(" ");
    if (!before) continue;
    try {
      const { plans: out, ms } = await plans(repoRoot, before, after);
      const pick = (name: string) => out.find((o) => o.label === name)!.plan;
      const [file, expanded] = [pick("file"), pick("expanded")];
      if (!file.selected.length && !expanded.selected.length) continue;
      const subject = (await execFile("git", ["log", "-1", "--format=%s", after], { cwd: repoRoot })).stdout.trim();
      console.log(`\n${before}..${after}  ${subject}  (${ms.toFixed(0)} ms)`);
      console.log(`  changed ${expanded.changed.files} files, unsupported: ${expanded.changed.unsupported.join(", ") || "none"}`);
      for (const labeled of out) console.log(`  ${line(labeled)}`);
      const excluded = expanded.excluded.map((p) => `${p.slug}(${p.reason} ${p.confidence})`);
      if (excluded.length) console.log(`  excluded ${excluded.join(", ")}`);
    } catch (err) {
      console.log(`\n${before}..${after}  error: ${(err as Error).message}`);
    }
  }
}

/**
 * What one Page refresh costs, measured: the COD-211 baseline run
 * (bench-20261007-0450-cda0) refreshed 2 Pages in each of its 5 diff trials.
 * Per Page, that is 47.4k input tokens (43.9k of them cached), 8.1k output
 * tokens and 33.7 s. The policies differ only in which Pages they hand to
 * the same refresh, so cost scales with the Pages selected.
 */
const MEASURED_PER_PAGE = { inputTokens: 47_400, cachedInputTokens: 43_853, outputTokens: 8_142, ms: 33_743 };

function quantile(values: readonly number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : 0;
}

/**
 * Score every case under every policy. With `repeat` above 1 each case is
 * planned that many times from a fresh anchor: the plans must come out
 * byte-identical (same planId), and the analysis latency is reported as a
 * distribution rather than one sample.
 */
async function evaluate(repoRoot: string, only: string[], repeat: number): Promise<number> {
  const parsed = fileSchema.parse(parseYaml(await readFile(join(repoRoot, CASES_FILE), "utf8")));
  const cases = only.length ? parsed.cases.filter((c) => only.includes(c.id)) : parsed.cases;
  const results: { id: string; covers: string[]; ms: number[]; scored: Scored[]; plans: Labeled[] }[] = [];
  let unstable = 0;
  for (const benchCase of cases) {
    const runs: { plans: Labeled[]; ms: number }[] = [];
    for (let i = 0; i < repeat; i += 1) runs.push(await plans(repoRoot, benchCase.before, benchCase.after));
    const out = runs[0].plans;
    const ids = (labeled: Labeled[]) => labeled.map(({ plan }) => plan.planId).join(",");
    if (runs.some((run) => ids(run.plans) !== ids(out))) {
      unstable += 1;
      console.log(`\n${benchCase.id}: PLAN IDENTITY DIFFERS ACROSS REPEATS`);
    }
    const ms = runs.map((run) => run.ms);
    const scored = out.map(({ label, plan }) => scorePlan(label, plan, benchCase.gold));
    results.push({ id: benchCase.id, covers: benchCase.covers, ms, scored, plans: out });
    console.log(
      `\n${benchCase.id}  [${benchCase.covers.join(", ")}]  ${benchCase.before}..${benchCase.after}  ` +
        `analysis ${quantile(ms, 0.5).toFixed(0)} ms (max ${Math.max(...ms).toFixed(0)}, n=${ms.length})`,
    );
    console.log(`  gold affected: ${benchCase.gold.affected.join(", ") || "—"}`);
    console.log(`  gold unaffected: ${benchCase.gold.unaffected.join(", ") || "—"}`);
    for (const s of scored) {
      console.log(
        `  ${s.policy.padEnd(20)} recall ${s.recall.toFixed(2)} · precision ${s.precision === null ? "—" : s.precision.toFixed(2)} · ` +
          `${s.agentCalls} calls · ${(s.inputTokens / 1000).toFixed(0)}k tokens` +
          `${s.falseNegatives.length ? ` · FN ${s.falseNegatives.join(", ")}` : ""}` +
          `${s.falsePositives.length ? ` · FP ${s.falsePositives.join(", ")}` : ""}` +
          `${s.unlabeled.length ? ` · unlabeled ${s.unlabeled.join(", ")}` : ""}` +
          `${s.revalidated.length ? ` · revalidate ${s.revalidated.join(", ")}` : ""}` +
          `${s.reviewed.length ? ` · review ${s.reviewed.join(", ")}` : ""}` +
          `${s.fallback ? ` · fallback ${s.fallback}` : ""}`,
      );
    }
    if (only.length) for (const { plan } of out) console.log(JSON.stringify(plan, null, 2));
  }

  const affectedTotal = cases.reduce((total, c) => total + c.gold.affected.length, 0);
  console.log(
    `\n${cases.length} cases · ${affectedTotal} gold-affected Pages · ${unstable} with unstable plan identity across ${repeat} repeat(s)`,
  );
  console.log(
    "\npolicy | refresh recall | false negatives | surfaced recall | precision (pooled) | false positives | unlabeled | " +
      "Pages refreshed | revalidated | to review | est. input tokens | est. output tokens | est. refresh time | fallbacks",
  );
  console.log("--- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | ---");
  for (const { label } of VARIANTS) {
    const rows = results.map((r) => r.scored.find((s) => s.policy === label)!);
    const sum = (f: (s: Scored) => number) => rows.reduce((total, s) => total + f(s), 0);
    const negatives = sum((s) => s.falseNegatives.length);
    const positives = sum((s) => s.falsePositives.length);
    const refreshed = sum((s) => s.selected.length);
    const truePositives = affectedTotal - negatives;
    const ratio = (n: number, d: number) => (d ? (n / d).toFixed(3) : "—");
    console.log(
      `${label} | ${ratio(truePositives, affectedTotal)} | ${negatives} | ` +
        `${ratio(affectedTotal - sum((s) => s.unsurfaced.length), affectedTotal)} | ` +
        `${ratio(truePositives, truePositives + positives)} | ${positives} | ` +
        `${sum((s) => s.unlabeled.length)} | ${refreshed} | ${sum((s) => s.revalidated.length)} | ${sum((s) => s.reviewed.length)} | ` +
        `${((refreshed * MEASURED_PER_PAGE.inputTokens) / 1000).toFixed(0)}k | ${((refreshed * MEASURED_PER_PAGE.outputTokens) / 1000).toFixed(0)}k | ` +
        `${((refreshed * MEASURED_PER_PAGE.ms) / 60_000).toFixed(1)} min | ${rows.filter((s) => s.fallback).length}`,
    );
  }
  const latencies = results.flatMap((r) => r.ms);
  console.log(
    `\nanalysis latency over ${latencies.length} plans: p50 ${quantile(latencies, 0.5).toFixed(0)} ms · ` +
      `p95 ${quantile(latencies, 0.95).toFixed(0)} ms · max ${Math.max(...latencies).toFixed(0)} ms`,
  );

  const outDir = join(repoRoot, "bench", "local");
  await mkdir(outDir, { recursive: true });
  const outPath = join(outDir, "impact-results.json");
  const rows = results.map((r) => ({
    id: r.id,
    covers: r.covers,
    ms: r.ms,
    scored: r.scored,
    plans: r.plans.map(({ label, plan }) => ({ label, summary: impactPlanSummary(plan) })),
  }));
  await writeFile(outPath, `${JSON.stringify(rows, null, 2)}\n`);
  console.log(`\njson ${outPath}`);
  return unstable ? 1 : 0;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const repoRoot = process.cwd();
  const pairAt = argv.indexOf("--pair");
  if (pairAt !== -1) {
    const [before, after] = (argv[pairAt + 1] ?? "").split("..");
    await withDiffAnchor(repoRoot, before, after, async (anchor) => {
      const input = await gatherImpactInput({ root: anchor.root, wikiDir: anchor.wikiDir, before, after });
      for (const change of input.changes) console.log(`  ${change.status} ${change.path} ${JSON.stringify(change.symbols)}`);
      for (const { label, policy } of VARIANTS) {
        const plan = planImpact({ revision: { before, after }, ...input, policy });
        console.log(`  ${line({ label, plan })}`);
        if (label === "expanded") {
          for (const note of plan.uncertainty) console.log(`    uncertainty ${note}`);
          for (const page of plan.excluded) console.log(`    excluded ${page.slug} ${page.reason} ${page.confidence} ${JSON.stringify(page.evidence.slice(0, 2))}`);
          for (const page of plan.selected.filter((p) => p.reason === "dependency")) console.log(`    dependency ${page.slug} ${page.confidence} ${JSON.stringify(page.evidence.slice(0, 2))}`);
        }
      }
    });
    return 0;
  }
  const dumpAt = argv.indexOf("--dump");
  if (dumpAt !== -1) {
    await dump(repoRoot, (argv[dumpAt + 1] ?? "").split(",").filter(Boolean));
    return 0;
  }
  const scanAt = argv.indexOf("--scan");
  if (scanAt !== -1) {
    const maxAt = argv.indexOf("--max-files");
    await scan(repoRoot, Number(argv[scanAt + 1] ?? 200), maxAt === -1 ? 8 : Number(argv[maxAt + 1]));
    return 0;
  }
  const exploreAt = argv.indexOf("--explore");
  if (exploreAt !== -1) {
    await explore(repoRoot, Number(argv[exploreAt + 1] ?? 30));
    return 0;
  }
  const only: string[] = [];
  for (let i = 0; i < argv.length; i += 1) if (argv[i] === "--case") only.push(argv[++i]);
  const repeatAt = argv.indexOf("--repeat");
  const repeat = repeatAt === -1 ? 1 : Number(argv[repeatAt + 1]);
  if (!Number.isInteger(repeat) || repeat < 1) throw new Error("--repeat expects a positive whole number");
  return evaluate(repoRoot, only, repeat);
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? `error: ${err.message}` : err);
    process.exit(1);
  },
);
