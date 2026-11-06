/**
 * COD-214: is the hybrid 8k EvidencePack good enough to be Ask's default for
 * the frozen configuration? Reads committed run records; makes no Agent call.
 * The gates and the interval live in src/lib/bench/ask-default-eval.ts, under
 * test; this script only loads the runs and prints what they decide.
 *
 *   pnpm bench:analyze-ask-default --base <runId> --pack <runId>
 *        [--routing <runId> --routing-pack <runId>]
 *
 * The held-out questions are the cases the COD-214 manifest declares itself;
 * the others are the COD-208 cases it includes.
 */

import { join } from "node:path";
import process from "node:process";

import {
  coldTrialCost,
  evaluateCompositeGates,
  evaluatePrimaryGates,
  fisherTwoSided,
  pairedSuccessDifference,
  sharedPrefixTokens,
  summarizeArm,
  type Gate,
  type TraceRound,
} from "@/lib/bench/ask-default-eval";
import { loadManifest } from "@/lib/bench/manifest";
import { EXPERIMENTS_DIR, loadTraces, loadTrials } from "@/lib/bench/runs";
import { mean } from "@/lib/bench/stats";
import type { BenchTrial } from "@/lib/bench/types";

const COD_208 = join(EXPERIMENTS_DIR, "cod-208", "qa-manifest.yaml");
const COD_214 = join(EXPERIMENTS_DIR, "cod-214", "qa-manifest.yaml");

const pct = (x: number) => (Number.isFinite(x) ? `${(100 * x).toFixed(0)}%` : "—");
const signed = (x: number) => `${x >= 0 ? "+" : ""}${(100 * x).toFixed(1)}`;

async function main(): Promise<number> {
  const repoRoot = process.cwd();
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const at = args.indexOf(name);
    return at === -1 ? null : (args[at + 1] ?? null);
  };
  const runs = { base: flag("--base"), pack: flag("--pack"), routing: flag("--routing"), "routing-pack": flag("--routing-pack") };
  if (!runs.base || !runs.pack || Boolean(runs.routing) !== Boolean(runs["routing-pack"])) {
    console.error(
      "usage: pnpm bench:analyze-ask-default --base <runId> --pack <runId> [--routing <runId> --routing-pack <runId>] (the composite arms come together)",
    );
    return 2;
  }

  const original = await loadManifest(join(repoRoot, COD_208));
  const study = await loadManifest(join(repoRoot, COD_214));
  const kindOf = new Map(study.cases.map((c) => [c.id, c.workflow === "qa" ? c.kind : undefined]));
  const inOriginal = new Set(original.cases.map((c) => c.id));
  const heldOut = new Set(study.cases.map((c) => c.id).filter((id) => !inOriginal.has(id)));

  const arms = new Map<string, BenchTrial[]>();
  for (const [name, run] of Object.entries(runs)) if (run) arms.set(name, await loadTrials(repoRoot, run));

  const slices: [string, (t: BenchTrial) => boolean][] = [
    ["all", () => true],
    ["held-out", (t) => heldOut.has(t.caseId)],
    ["COD-208", (t) => !heldOut.has(t.caseId)],
    ["locate", (t) => kindOf.get(t.caseId) === "locate"],
    ["symbol", (t) => kindOf.get(t.caseId) === "symbol"],
    ["behavior", (t) => kindOf.get(t.caseId) === "behavior"],
  ];

  console.log("arm | slice | n | success | strict precision | unverified-quote trials | failed | p50 s | mean s | in | cached | out | reasoning | mean cost | total cost");
  console.log("--- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | ---");
  for (const [name, rows] of arms) {
    for (const [slice, keep] of slices) {
      const s = summarizeArm(rows.filter(keep));
      console.log(
        `${name} | ${slice} | ${s.n} | ${pct(s.success)} (${s.successes}) | ${pct(s.strictPrecision)} | ${pct(s.unverified)} | ${s.failed} | ${(s.p50Ms / 1000).toFixed(1)} | ${(s.meanMs / 1000).toFixed(1)} | ${(s.input / 1000).toFixed(1)}k | ${(s.cached / 1000).toFixed(1)}k | ${(s.output / 1000).toFixed(2)}k | ${(s.reasoning / 1000).toFixed(2)}k | $${s.meanCost.toFixed(5)} | $${s.totalCost.toFixed(4)}`,
      );
    }
  }

  console.log("\nper case: success over trials");
  const cases = [...new Set([...arms.values()].flat().map((t) => t.caseId))].sort();
  console.log(["case", "kind", "set", ...arms.keys()].join(" | "));
  for (const id of cases) {
    const cells = [...arms.values()].map((rows) => {
      const own = rows.filter((t) => t.caseId === id);
      return `${own.filter((t) => t.success).length}/${own.length}`;
    });
    console.log([id, kindOf.get(id) ?? "?", heldOut.has(id) ? "held-out" : "COD-208", ...cells].join(" | "));
  }

  const difference = (label: string, base: BenchTrial[], treatment: BenchTrial[]) => {
    console.log(`\n${label}: success difference, paired cluster bootstrap over questions (10,000 draws, seed 214)`);
    for (const [slice, keep] of slices.slice(0, 3)) {
      const b = base.filter(keep);
      const t = treatment.filter(keep);
      const d = pairedSuccessDifference(b, t);
      const sb = summarizeArm(b);
      const st = summarizeArm(t);
      const p = fisherTwoSided(st.successes, st.n, sb.successes, sb.n);
      console.log(
        `${slice} | ${d.questions} questions | ${signed(d.diff)} points | 95% CI [${signed(d.lo)}, ${signed(d.hi)}] | Fisher on pooled trials p = ${p.toFixed(3)}`,
      );
    }
  };
  const show = (gates: readonly Gate[]) => {
    for (const gate of gates) console.log(`${gate.pass ? "PASS" : "FAIL"} ${gate.name}: ${gate.detail}`);
  };

  const base = arms.get("base")!;
  const pack = arms.get("pack")!;
  difference("pack against base", base, pack);
  const primary = evaluatePrimaryGates({ base, pack, heldOut });
  console.log("\npre-declared gates (COD-214): pack against base");
  show(primary.gates);

  let composite: ReturnType<typeof evaluateCompositeGates> | null = null;
  const routing = arms.get("routing");
  const routingPack = arms.get("routing-pack");
  if (routing && routingPack) {
    difference("routing-pack against routing", routing, routingPack);
    composite = evaluateCompositeGates({ routing, routingPack });
    console.log("\npre-declared gates (COD-214): routing-pack against routing");
    show(composite.gates);
  }

  // The pre-registered rule needs every gate; with no composite arms it cannot ship.
  const decision =
    !primary.ship || composite?.pass === false
      ? "DO NOT SHIP"
      : composite
        ? "SHIP the pack as the frozen configuration's default"
        : "INCOMPLETE: the composite gates were not evaluated (pass --routing and --routing-pack)";
  console.log(`\npre-registered decision: ${decision}`);

  // Not pre-registered (COD-214's review): what a question costs the first
  // time it is asked. Each trial re-sends its question's prompt, and concurrent
  // arms send the same pack, so the measured cost reads most of a pack from the
  // provider's cache. Needs the runs' local traces.
  const costs = new Map<string, { prefix: number; measured: number; first: number; cold: number }>();
  for (const [name, run] of Object.entries(runs)) {
    const traces = run ? await loadTraces(repoRoot, run) : null;
    if (!traces) continue;
    const trialsOf = traces.trials.map((events) => ({
      trialIndex: events.find((e) => e.kind === "trial-start")?.trialIndex,
      rounds: events.flatMap((e): TraceRound[] =>
        e.kind === "round" && e.usage ? [{ invocation: e.invocation, round: e.round, usage: e.usage }] : [],
      ),
    }));
    const prefix = sharedPrefixTokens(trialsOf.map((t) => t.rounds));
    const measured = (t: { rounds: TraceRound[] }) => coldTrialCost(t.rounds, Infinity);
    costs.set(name, {
      prefix,
      measured: mean(trialsOf.map(measured)),
      first: mean(trialsOf.filter((t) => t.trialIndex === 0).map(measured)),
      cold: mean(trialsOf.map((t) => coldTrialCost(t.rounds, prefix))),
    });
  }
  if (costs.size) {
    console.log(
      "\ncost per question from the traces (not pre-registered): as measured, trial 0 only, and cold (first-round cache hits beyond the shared prefix priced as misses)",
    );
    console.log("arm | shared prefix | measured | trial 0 | cold");
    console.log("--- | --- | --- | --- | ---");
    const usd = (x: number) => "$" + x.toFixed(5);
    for (const [name, c] of costs) {
      console.log([name, c.prefix, usd(c.measured), usd(c.first), usd(c.cold)].join(" | "));
    }
    for (const [treatment, baseline] of [["pack", "base"], ["routing-pack", "routing"]] as const) {
      const t = costs.get(treatment);
      const b = costs.get(baseline);
      if (!t || !b) continue;
      const ratio = (key: "measured" | "first" | "cold") => (t[key] / b[key]).toFixed(2) + "x";
      console.log(`${treatment} against ${baseline}: measured ${ratio("measured")}, trial 0 ${ratio("first")}, cold ${ratio("cold")}`);
    }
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
