// COD-208: compare qa arms per question kind, and replay the Ask routing
// policy offline over their trials. Reads committed run records and local
// traces; makes no Agent call.
//
//   node --experimental-strip-types scripts/analyze-routing.mjs
//        --arm high=<runId> --arm none=<runId> ...
//        [--routed none-pack] [--fallback high] [--pack-run <runId>]
//        [--compare <always-fallback runId> <routed runId>]
//
// The replay imports src/lib/wiki/search/ask-routing.ts, so Node needs type
// stripping: on by default only from 22.18 / 23.6, and the flag is harmless
// where it is.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const arms = new Map();
let routedArm = null;
let fallbackArm = null;
let packRun = null;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--arm") {
    const [name, run] = args[++i].split("=");
    arms.set(name, run);
  } else if (args[i] === "--routed") routedArm = args[++i];
  else if (args[i] === "--fallback") fallbackArm = args[++i];
  else if (args[i] === "--pack-run") packRun = args[++i];
}

const gold = JSON.parse(readFileSync("bench/experiments/cod-208/qa-gold.json", "utf8"));
const kindOf = new Map(gold.map((g) => [g.id, g.kind]));
kindOf.set("qa-agent-capacity-pool", "behavior");
const questionOf = new Map(gold.map((g) => [g.id, g.question]));
questionOf.set(
  "qa-agent-capacity-pool",
  "How does CodeWiki bound the number of Agent invocations running at once, and what happens to a call that arrives while the pool is full?",
);

function trials(run) {
  for (const dir of ["bench/results", "bench/local"]) {
    const file = join(dir, run, "trials.jsonl");
    if (existsSync(file)) return readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  }
  throw new Error(`no trials for ${run}`);
}

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const quantile = (xs, q) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : NaN;
};
const pct = (x) => (Number.isFinite(x) ? `${(100 * x).toFixed(0)}%` : "—");

function stats(rows) {
  const usage = rows.map((r) => r.usage?.value).filter(Boolean);
  return {
    n: rows.length,
    success: mean(rows.map((r) => (r.success ? 1 : 0))),
    recall: mean(rows.map((r) => r.scores?.recall ?? 0)),
    strictPrecision: mean(rows.map((r) => ((r.scores?.precision ?? 0) === 1 ? 1 : 0))),
    unverified: mean(rows.map((r) => ((r.notes?.unverifiedQuotes ?? 0) > 0 ? 1 : 0))),
    failed: rows.filter((r) => r.failure).length,
    p50ms: quantile(rows.map((r) => r.durationMs), 0.5),
    meanMs: mean(rows.map((r) => r.durationMs)),
    input: mean(usage.map((u) => u.inputTokens)),
    cached: mean(usage.map((u) => u.cachedInputTokens ?? 0)),
    output: mean(usage.map((u) => u.outputTokens)),
    reasoning: mean(usage.map((u) => u.reasoningTokens ?? 0)),
  };
}

const byArm = new Map([...arms].map(([name, run]) => [name, trials(run)]));
const kinds = ["locate", "symbol", "behavior"];
console.log("arm | kind | n | success | recall | strict precision | unverified-quote trials | failed | p50 s | in | cached | out | reasoning");
console.log("--- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | ---");
for (const [name, rows] of byArm) {
  for (const kind of ["all", ...kinds]) {
    const s = stats(kind === "all" ? rows : rows.filter((r) => kindOf.get(r.caseId) === kind));
    console.log(
      `${name} | ${kind} | ${s.n} | ${pct(s.success)} | ${s.recall.toFixed(2)} | ${pct(s.strictPrecision)} | ${pct(s.unverified)} | ${s.failed} | ${(s.p50ms / 1000).toFixed(1)} | ${(s.input / 1000).toFixed(1)}k | ${(s.cached / 1000).toFixed(1)}k | ${(s.output / 1000).toFixed(2)}k | ${(s.reasoning / 1000).toFixed(2)}k`,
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
const retrieval = new Map();
if (packRun) {
  const dir = join("bench/traces", packRun);
  for (const file of readdirSync(dir)) {
    const events = readFileSync(join(dir, file), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const start = events.find((e) => e.kind === "trial-start");
    const pack = events.find((e) => e.kind === "evidence-pack");
    if (!start || !pack || retrieval.has(start.caseId)) continue;
    const best = new Map();
    for (const item of pack.pack.items) {
      const page = item.location?.slug ?? item.id;
      if (!best.has(page)) best.set(page, item.score);
    }
    retrieval.set(start.caseId, [...best].map(([page, score]) => ({ page, score })).sort((a, b) => b.score - a.score));
  }
}

if (routedArm && fallbackArm && retrieval.size) {
  const { decideAskRoute, FROZEN_ASK_CONFIGURATION, DEFAULT_ASK_ROUTING_POLICY } = await import(
    pathToFileURL(join(process.cwd(), "src/lib/wiki/search/ask-routing.ts")).href
  );
  console.log("\nrouting decisions under the default policy");
  for (const id of cases) {
    const d = decideAskRoute(
      { question: questionOf.get(id), transcriptTurns: 0, agent: { ...FROZEN_ASK_CONFIGURATION }, retrieval: retrieval.get(id) ?? null, enabled: true },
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
  // DeepSeek list prices for deepseek-v4-flash, peak, USD per million tokens
  // (api-docs.deepseek.com/quick_start/pricing, read 2026-10-07).
  const PRICE = { cacheHit: 0.006, cacheMiss: 0.3, output: 1.2 };
  const cost = (u) =>
    ((u.inputTokens - (u.cachedInputTokens ?? 0)) * PRICE.cacheMiss + (u.cachedInputTokens ?? 0) * PRICE.cacheHit + u.outputTokens * PRICE.output) / 1e6;
  const routing = new Map();
  const dir = join("bench/traces", routedRun);
  for (const file of readdirSync(dir)) {
    const events = readFileSync(join(dir, file), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const start = events.find((e) => e.kind === "trial-start");
    const event = events.find((e) => e.kind === "ask-routing");
    if (start && event) routing.set(`${start.caseId}#${start.trialIndex}`, event.routing);
  }
  const fb = trials(fallbackRun);
  const rt = trials(routedRun);
  const summarize = (rows, label) => {
    const s = stats(rows);
    const usage = rows.map((r) => r.usage?.value).filter(Boolean);
    const dollars = usage.map(cost);
    return { label, ...s, cost: mean(dollars), totalCost: dollars.reduce((a, b) => a + b, 0) };
  };
  const routedRows = rt.filter((r) => routing.get(`${r.caseId}#${r.trialIndex}`)?.decision.route === "routed");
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
      `${s.label} | ${s.n} | ${pct(s.success)} | ${pct(s.strictPrecision)} | ${pct(s.unverified)} | ${s.failed} | ${(s.p50ms / 1000).toFixed(1)} | ${(s.meanMs / 1000).toFixed(1)} | ${(s.input / 1000).toFixed(1)}k | ${(s.cached / 1000).toFixed(1)}k | ${(s.output / 1000).toFixed(2)}k | $${s.cost.toFixed(5)} | $${s.totalCost.toFixed(4)}`,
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
  const causes = {};
  for (const r of fellBack) causes[r.fallback] = (causes[r.fallback] ?? 0) + 1;
  const reasons = {};
  for (const r of records) for (const reason of r.decision.reasons) reasons[reason] = (reasons[reason] ?? 0) + 1;
  console.log(`\nrouted ${routedN}/${records.length} turns (${pct(routedN / records.length)}); fell back ${fellBack.length} (${pct(fellBack.length / Math.max(1, routedN))} of routed)`);
  console.log("fallback causes:", JSON.stringify(causes));
  console.log("decision reasons:", JSON.stringify(reasons));
  console.log("max attempts in one turn:", Math.max(...records.map((r) => r.attempts.length)));
  console.log("\nper routed question: fallback success / routed success");
  for (const id of [...routedKeys].sort()) {
    const f = fb.filter((r) => r.caseId === id);
    const t = rt.filter((r) => r.caseId === id);
    const fbk = t.filter((r) => routing.get(`${r.caseId}#${r.trialIndex}`)?.fallback).length;
    console.log(`${id} | ${f.filter((r) => r.success).length}/${f.length} | ${t.filter((r) => r.success).length}/${t.length} | fell back ${fbk}`);
  }
}
