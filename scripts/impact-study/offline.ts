import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { arch, cpus, platform, release, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { selectImpactStrategy } from "@/lib/wiki/workspace-impact/strategy";
import { checks, verifyScenario } from "./experiment-gold";
import { offlineSignals, prepareScenario, type ExperimentFixture } from "./experiment-fixture";
import { sourceSearch } from "./fallback";
import { gold } from "./gold";
import { compact, detail, expand, summary } from "./impact";
import { scenarios, strata, type Scenario } from "./scenarios";

export const experimentOutput = resolve("bench/local/workspace-impact-progressive");

// Covers the exposed files (including dirty/missing inputs), Git pins and
// map availability. These fingerprints stay on the evaluator side.
const snapshots: Record<Scenario["id"], string> = {
  catalog: "df19512243ea22d31f080baf01c593e750437c748b0ee11f2a813e35296beba6",
  fares: "299b2ef9821ccc1bf4fa55a1bded683910640be3434cde46588611d072cf0658",
  dispatch: "bd0e14c826bea053cfcb40b6e41ab9164af544f0d5c7e709bf714827cd7f2cc4",
  local: "2e2f6a2ecc9d87a8a4ed92579c16eb5b22197ea3cb431c93f2e9d90a809ecedb",
  routes: "3204384521b47694c4734d9072fbc7ba8ba79d22c9561f5c4d6bdbec1f2cfcf1",
  fanout: "10d7886a28cac847309570dc2308cc2f33a6c7703bf1a1fa8e52eef1ada4a7af",
  shipments: "ac7d99642e7ac0affd939280384cd2cd68eadcead95de3525ad5cf72d56f27a7",
  inventory: "13b87874872b840817d4f75cb72ce0e90521d7de7e92129f41d50dc98cad9bf5",
};

export function checkPins(spec: Scenario, f: ExperimentFixture) {
  const id = spec.id;
  if (snapshots[id] !== f.basis.snapshot) throw new Error("Study fixture drift: " + id);
  if ((id === "catalog" || id === "fares" || id === "dispatch") && !isDeepStrictEqual(f.pins, gold[id].pins)) {
    throw new Error("Historical fixture drift: " + id);
  }
}

function coverage(spec: Scenario, files: string[]) {
  const all = checks[spec.id];
  function count(reach: "direct" | "indirect" | "negative") {
    const candidates = all.filter(w => w.reach === reach);
    const missed = candidates.filter(w => !files.includes(w.file));
    return { total: candidates.length, surfaced: candidates.length - missed.length,
      highMisses: missed.filter(w => w.severity === "high").length };
  }
  return { direct: count("direct"), indirect: count("indirect"), negative: count("negative") };
}

function replay(
  spec: Scenario, f: ExperimentFixture, phase: "cold" | "warm", reverse: boolean, progress: Record<string, unknown>,
) {
  // Counterbalance order. Each CLI invocation is a fresh process. V1 and
  // compact use separate slots and neither can reuse a previous analysis.
  const query = { member: f.member, input: f.input };
  function measure<T extends { stats: object }>(stage: string, fn: () => T) {
    progress.stage = stage;
    const call = fn();
    progress[stage] = call.stats;
    return call;
  }
  const forced = () => measure("hint", () => compact(f, query, "hint"));
  const first = reverse ? forced() : null;
  const legacy = measure("summary", () => summary(f, spec, "pilot"));
  const hint = first ?? forced();
  const selected = [...legacy.view.items].sort((a, b) =>
    Number(a.target.memberId === legacy.context.memberId) - Number(b.target.memberId === legacy.context.memberId));
  const batch = hint.view.candidates.slice(0, 5).flatMap(item => item.id ? [item.id] : []);
  const expanded = batch.length && hint.context ? measure("expand", () => expand(f, hint.context!, batch)) : null;
  const detailed = selected.length ? measure("detail", () => detail(f, legacy.context, selected.slice(0, 5).map(i => i.id))) : null;
  const signals = offlineSignals(spec, f.diff);
  const policy = selectImpactStrategy("auto", signals);
  const optional = policy.selected === "hint" ? measure("auto", () => compact(f, query, "auto", signals)) : null;
  progress.stage = "checks";
  const anchors = hint.view.candidates.flatMap(c => c.anchor && c.anchor.basis === "current"
    ? [hint.view.members[c.member].name + "/" + c.anchor.path] : []);
  const source = sourceSearch(f.files, spec.repos[0].name, f.diff, optional?.view);
  const independent = sourceSearch(f.files, spec.repos[0].name, f.diff);
  const searched = coverage(spec, source.files);
  if (searched.direct.surfaced !== searched.direct.total || searched.indirect.surfaced !== searched.indirect.total) {
    throw new Error("Source fallback missed a known positive.");
  }
  if ([hint, legacy, expanded, detailed, optional].some(call => call && call.stats.analyses.length !== 1) ||
    hint.stats.payloadBytes > 3072 || (optional && optional.stats.payloadBytes > 3072) ||
    (expanded && expanded.stats.payloadBytes > 6144)) {
    throw new Error("Unexpected analysis count or response bytes.");
  }
  return {
    schema: "workspace-impact-progressive/offline-1", case: spec.id, stratum: strata[spec.id], phase,
    order: reverse ? "CB" : "BC", status: "ok", ...f.basis, repositories: spec.repos.length, pins: f.pins,
    prepMs: Math.round(f.prepMs), mapMs: Math.round(f.mapMs), summary: legacy.stats, detail: detailed?.stats,
    hint: hint.stats, expand: expanded?.stats, auto: optional?.stats ?? null, policy,
    candidates: hint.view.candidates.length, reasons: hint.view.reasons.length,
    hintStatus: hint.view.status, overflow: hint.view.overflow ?? false,
    gaps: hint.view.gaps, omitted: hint.view.omitted, expansionOmitted: expanded?.view.omitted,
    currentAnchors: coverage(spec, anchors), search: { ...source, coverage: searched },
    independentSearch: { ...independent, coverage: coverage(spec, independent.files) },
    behavioralWitnesses: checks[spec.id].length, referenceFix: "passed",
  };
}

export async function offlineProgressive() {
  const folder = join(experimentOutput, "runs");
  await mkdir(folder, { recursive: true });
  const run = new Date().toISOString().replaceAll(":", "-");
  const archive = join(folder, run + ".jsonl");
  const latest = join(experimentOutput, "offline.jsonl");
  const machine = { platform: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model,
    cores: cpus().length, memory: totalmem(), node: process.version };
  await writeFile(archive, "", { flag: "wx" });
  await writeFile(latest, "");
  async function record(row: object) {
    const line = JSON.stringify({ ...row, run, machine }) + "\n";
    await appendFile(archive, line);
    await appendFile(latest, line);
  }
  let failures = 0;
  for (const [i, spec] of scenarios.entries()) {
    let f: ExperimentFixture | undefined;
    try {
      await verifyScenario(spec);
      f = await prepareScenario(spec);
      checkPins(spec, f);
      for (const phase of ["cold", "warm"] as const) {
        const progress: Record<string, unknown> = {};
        const start = performance.now();
        try {
          const row = replay(spec, f, phase, Boolean(i % 2) !== (phase === "warm"), progress);
          await record(row);
          console.log(spec.id, phase, row.summary.payloadBytes, row.hint.payloadBytes,
            row.hint.ms, row.expand?.ms, row.candidates, row.omitted.candidates, row.policy.selected);
        } catch (error) {
          failures++;
          await record({ schema: "workspace-impact-progressive/offline-1", case: spec.id, phase, status: "failed",
            ...progress, ...f.basis, elapsedMs: Math.round(performance.now() - start), prepMs: f.prepMs, mapMs: f.mapMs });
          console.error(spec.id, phase, error instanceof Error ? error.message : "Replay failed.");
        }
      }
    } catch (error) {
      failures++;
      await record({ schema: "workspace-impact-progressive/offline-1", case: spec.id, status: "setup-failed" });
      console.error(spec.id, error instanceof Error ? error.message : "Setup failed.");
    } finally {
      await f?.dispose();
    }
  }
  if (failures) throw new Error("Review failed offline trials: " + failures);
}
