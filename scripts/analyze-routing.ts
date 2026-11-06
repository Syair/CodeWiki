/**
 * COD-208: compare qa arms per question kind, and replay the Ask routing
 * policy offline over their trials. Reads committed run records and local
 * traces; makes no Agent call.
 *
 *   pnpm bench:analyze-routing --arm high=<runId> --arm none=<runId> ...
 *        [--routed none-pack] [--fallback high] [--pack-run <runId>]
 *        [--compare <always-fallback runId> <routed runId>]
 *
 * Kinds and questions come from the COD-208 manifest.
 */

import { join } from "node:path";
import process from "node:process";

import { summarizeArm, type ArmSummary } from "@/lib/bench/ask-default-eval";
import { loadManifest } from "@/lib/bench/manifest";
import { EXPERIMENTS_DIR, loadTraces, loadTrials } from "@/lib/bench/runs";
import type { BenchTrial, QaCase } from "@/lib/bench/types";
import { rankedPages } from "@/lib/evidence/pack";
import {
  DEFAULT_ASK_ROUTING_POLICY,
  FROZEN_ASK_CONFIGURATION,
  decideAskRoute,
  type AskRoutingRecord,
} from "@/lib/wiki/ask/ask-routing";

const MANIFEST = join(EXPERIMENTS_DIR, "cod-208", "qa-manifest.yaml");

const pct = (x: number) => (Number.isFinite(x) ? `${(100 * x).toFixed(0)}%` : "—");

async function main(): Promise<number> {
  const repoRoot = process.cwd();
  const args = process.argv.slice(2);
  const arms = new Map<string, string>();
  let routedArm: string | null = null;
  let fallbackArm: string | null = null;
  let packRun: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--arm") {
      const [name, run] = (args[++i] ?? "").split("=");
      arms.set(name, run);
    } else if (args[i] === "--routed") routedArm = args[++i];
    else if (args[i] === "--fallback") fallbackArm = args[++i];
    else if (args[i] === "--pack-run") packRun = args[++i];
  }

  const qa = (await loadManifest(join(repoRoot, MANIFEST))).cases.filter((c): c is QaCase => c.workflow === "qa");
  const kindOf = new Map(qa.map((c) => [c.id, c.kind]));
  const questionOf = new Map(qa.map((c) => [c.id, c.question]));

  const byArm = new Map<string, BenchTrial[]>();
  for (const [name, run] of arms) byArm.set(name, await loadTrials(repoRoot, run));
  const kinds = ["locate", "symbol", "behavior"];
  console.log("arm | kind | n | success | recall | strict precision | unverified-quote trials | failed | p50 s | in | cached | out | reasoning");
  console.log("--- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | ---");
  for (const [name, rows] of byArm) {
    for (const kind of ["all", ...kinds]) {
      const s = summarizeArm(kind === "all" ? rows : rows.filter((r) => kindOf.get(r.caseId) === kind));
      console.log(
        `${name} | ${kind} | ${s.n} | ${pct(s.success)} | ${s.recall.toFixed(2)} | ${pct(s.strictPrecision)} | ${pct(s.unverified)} | ${s.failed} | ${(s.p50Ms / 1000).toFixed(1)} | ${(s.input / 1000).toFixed(1)}k | ${(s.cached / 1000).toFixed(1)}k | ${(s.output / 1000).toFixed(2)}k | ${(s.reasoning / 1000).toFixed(2)}k`,
      );
    }
  }

  console.log("\nper case: success over trials");
  const cases = [...new Set([...byArm.values()].flat().map((r) => r.caseId))].sort();
  console.log(["case", "kind", ...byArm.keys()].join(" | "));
  for (const id of cases) {
    const cells = [...byArm.values()].map((rows) => {
      const own = rows.filter((r) => r.caseId === id);
      return `${own.filter((r) => r.success).length}/${own.length}`;
    });
    console.log([id, kindOf.get(id), ...cells].join(" | "));
  }

  // Retrieval features per question, from a pack arm's traces (packs are deterministic).
  const retrieval = new Map<string, { page: string; score: number }[]>();
  if (packRun) {
    for (const events of (await loadTraces(repoRoot, packRun))?.trials ?? []) {
      const start = events.find((e) => e.kind === "trial-start");
      const pack = events.find((e) => e.kind === "evidence-pack");
      if (!start || !pack || retrieval.has(start.caseId)) continue;
      retrieval.set(start.caseId, rankedPages(pack.pack));
    }
  }

  if (routedArm && fallbackArm && retrieval.size) {
    console.log("\nrouting decisions under the default policy");
    for (const id of cases) {
      const question = questionOf.get(id);
      if (question === undefined) continue;
      const d = decideAskRoute(
        { question, transcriptTurns: 0, agent: { ...FROZEN_ASK_CONFIGURATION }, retrieval: retrieval.get(id) ?? null, enabled: true },
        DEFAULT_ASK_ROUTING_POLICY,
      );
      console.log(`${id} | ${kindOf.get(id)} | ${d.route} | ${d.reasons.join(",")} | conf ${d.confidence} | top ${d.features.topScore} margin ${d.features.margin} | kinds ${d.features.kinds.join("+")}`);
    }
  }

  // --compare: the routed run against always-fallback, with the routing
  // decisions and fallbacks each routed trial's trace recorded.
  const compareAt = args.indexOf("--compare");
  if (compareAt !== -1) {
    const [fallbackRun, routedRun] = [args[compareAt + 1], args[compareAt + 2]];
    const traces = await loadTraces(repoRoot, routedRun);
    if (!traces) {
      console.error(`error: --compare reads the routing decisions from ${routedRun}'s local traces, and it has none`);
      return 1;
    }
    const routing = new Map<string, AskRoutingRecord>();
    for (const events of traces.trials) {
      const start = events.find((e) => e.kind === "trial-start");
      const event = events.find((e) => e.kind === "ask-routing");
      if (start && event) routing.set(`${start.caseId}#${start.trialIndex}`, event.routing);
    }
    const routingOf = (r: BenchTrial) => routing.get(`${r.caseId}#${r.trialIndex}`);
    const fb = await loadTrials(repoRoot, fallbackRun);
    const rt = await loadTrials(repoRoot, routedRun);
    const summarize = (rows: BenchTrial[], label: string): ArmSummary & { label: string } => ({ label, ...summarizeArm(rows) });
    const routedRows = rt.filter((r) => routingOf(r)?.decision.route === "routed");
    const routedKeys = new Set(routedRows.map((r) => r.caseId));
    const rows = [
      summarize(fb, "always-fallback · all"),
      summarize(rt, "routed policy · all"),
      summarize(fb.filter((r) => routedKeys.has(r.caseId)), "always-fallback · routed questions"),
      summarize(routedRows, "routed policy · routed turns"),
    ];
    console.log("\nrun | n | success | strict precision | unverified-quote trials | failed | p50 s | mean s | in | cached | out | mean cost | total cost");
    console.log("--- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | ---");
    for (const s of rows) {
      console.log(
        `${s.label} | ${s.n} | ${pct(s.success)} | ${pct(s.strictPrecision)} | ${pct(s.unverified)} | ${s.failed} | ${(s.p50Ms / 1000).toFixed(1)} | ${(s.meanMs / 1000).toFixed(1)} | ${(s.input / 1000).toFixed(1)}k | ${(s.cached / 1000).toFixed(1)}k | ${(s.output / 1000).toFixed(2)}k | $${s.meanCost.toFixed(5)} | $${s.totalCost.toFixed(4)}`,
      );
    }
    // The quality floor ADR-0069 declared before the evaluation ran.
    const [fallbackAll, routedAll, fallbackSame, routedTurns] = rows;
    const successFloor = fallbackAll.success - 0.05;
    const successHolds = routedAll.success >= successFloor;
    const quotesHold = routedTurns.unverified <= fallbackSame.unverified;
    console.log("\nquality floor (ADR-0069)");
    console.log(
      `${successHolds ? "PASS" : "FAIL"} overall success ${pct(routedAll.success)} against always-fallback ${pct(fallbackAll.success)}: ` +
        `may be no more than 5 points below (floor ${(100 * successFloor).toFixed(1)}%)`,
    );
    console.log(
      `${quotesHold ? "PASS" : "FAIL"} unverified-quote trials on routed turns ${pct(routedTurns.unverified)} ` +
        `against always-fallback's ${pct(fallbackSame.unverified)} on the same questions: may be no more frequent`,
    );

    const records = [...routing.values()];
    const routedN = records.filter((r) => r.decision.route === "routed").length;
    const fellBack = records.filter((r) => r.fallback !== null);
    const causes: Record<string, number> = {};
    for (const r of fellBack) causes[r.fallback!] = (causes[r.fallback!] ?? 0) + 1;
    const reasons: Record<string, number> = {};
    for (const r of records) for (const reason of r.decision.reasons) reasons[reason] = (reasons[reason] ?? 0) + 1;
    console.log(`\nrouted ${routedN}/${records.length} turns (${pct(routedN / records.length)}); fell back ${fellBack.length} (${pct(fellBack.length / Math.max(1, routedN))} of routed)`);
    console.log("fallback causes:", JSON.stringify(causes));
    console.log("decision reasons:", JSON.stringify(reasons));
    console.log("max attempts in one turn:", Math.max(...records.map((r) => r.attempts.length)));
    console.log("\nper routed question: fallback success / routed success");
    for (const id of [...routedKeys].sort()) {
      const f = fb.filter((r) => r.caseId === id);
      const t = rt.filter((r) => r.caseId === id);
      const fbk = t.filter((r) => routingOf(r)?.fallback).length;
      console.log(`${id} | ${f.filter((r) => r.success).length}/${f.length} | ${t.filter((r) => r.success).length}/${t.length} | fell back ${fbk}`);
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
