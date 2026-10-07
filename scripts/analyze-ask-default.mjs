// COD-214: is the hybrid 8k EvidencePack good enough to be Ask's default for
// the frozen configuration? Reads committed run records; makes no Agent call.
// The gates and the interval live in src/lib/bench/ask-default-eval.ts, under
// test; this script only loads the runs and prints what they decide.
//
//   node --experimental-strip-types scripts/analyze-ask-default.mjs
//        --base <runId> --pack <runId> [--routing <runId> --routing-pack <runId>]
//
// The held-out questions are the cases in bench/experiments/cod-214/qa-gold.json;
// the others are COD-208's.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const {
  evaluateCompositeGates,
  evaluatePrimaryGates,
  fisherTwoSided,
  pairedSuccessDifference,
  summarizeArm,
} = await import(pathToFileURL(join(process.cwd(), "src/lib/bench/ask-default-eval.ts")).href);

const args = process.argv.slice(2);
const flag = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? null : args[at + 1];
};
const runs = { base: flag("--base"), pack: flag("--pack"), routing: flag("--routing"), "routing-pack": flag("--routing-pack") };
if (!runs.base || !runs.pack) {
  console.error("usage: analyze-ask-default.mjs --base <runId> --pack <runId> [--routing <runId> --routing-pack <runId>]");
  process.exit(2);
}

const readGold = (file) => JSON.parse(readFileSync(file, "utf8"));
const original = readGold("bench/experiments/cod-208/qa-gold.json");
const heldOutGold = readGold("bench/experiments/cod-214/qa-gold.json");
const kindOf = new Map([...original, ...heldOutGold].map((g) => [g.id, g.kind]));
kindOf.set("qa-agent-capacity-pool", "behavior");
const heldOut = new Set(heldOutGold.map((g) => g.id));

function trials(run) {
  for (const dir of ["bench/results", "bench/local"]) {
    const file = join(dir, run, "trials.jsonl");
    if (existsSync(file)) return readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  }
  throw new Error(`no trials for ${run}`);
}

const arms = new Map(Object.entries(runs).filter(([, run]) => run).map(([name, run]) => [name, trials(run)]));
const pct = (x) => (Number.isFinite(x) ? `${(100 * x).toFixed(0)}%` : "—");
const signed = (x) => `${x >= 0 ? "+" : ""}${(100 * x).toFixed(1)}`;

const slices = [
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

function difference(label, base, treatment) {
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
}

const show = (gates) => {
  for (const gate of gates) console.log(`${gate.pass ? "PASS" : "FAIL"} ${gate.name}: ${gate.detail}`);
};

difference("pack against base", arms.get("base"), arms.get("pack"));
const primary = evaluatePrimaryGates({ base: arms.get("base"), pack: arms.get("pack"), heldOut });
console.log("\npre-declared gates (COD-214): pack against base");
show(primary.gates);

let composite = null;
if (arms.has("routing") && arms.has("routing-pack")) {
  difference("routing-pack against routing", arms.get("routing"), arms.get("routing-pack"));
  composite = evaluateCompositeGates({ routing: arms.get("routing"), routingPack: arms.get("routing-pack") });
  console.log("\npre-declared gates (COD-214): routing-pack against routing");
  show(composite.gates);
}

console.log(
  `\ndecision: ${primary.ship && (composite?.pass ?? true) ? "SHIP the pack as the frozen configuration's default" : "DO NOT SHIP"}` +
    (composite ? "" : " (composite arms not given)"),
);
