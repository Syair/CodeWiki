/**
 * COD-310. Offline replay by default. Each --live invocation reserves and
 * executes exactly one case, arm and phase. Never called by CI.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { cases, materialize, type Fixture } from "./impact-study/fixtures";
import { checkWitnesses, gold } from "./impact-study/gold";
import { budgets, detail, summary, type Budget } from "./impact-study/impact";
import { live, output } from "./impact-study/live";
import { serve } from "./impact-study/tools";
import { summarize } from "./impact-study/report";
import { offlineProgressive } from "./impact-study/offline";
import { liveProgressive, plan } from "./impact-study/experiment-live";
import { scoreProgressive } from "./impact-study/experiment-score";
import { smoke } from "./impact-study/smoke";
import type { StudyCase } from "./impact-study/cases";

function replay(spec: StudyCase, f: Fixture, budget: Budget, phase: string) {
  const result = summary(f, spec, budget);
  const { items, evidence, members, omittedItems, coverage } = result.view;
  const name = (id: string) => members.find(m => m.id === id)!.name;
  const consumer = items.filter(i => i.target.memberId !== result.context.memberId);
  const ids = [...consumer, ...items.filter(i => !consumer.includes(i))]
    .slice(0, budgets[budget].detailItems).map(i => i.id);
  const more = ids.length ? detail(f, result.context, ids) : null;
  return {
    case: spec.id, budget, phase, prepMs: Math.round(f.prepMs), mapMs: Math.round(f.mapMs),
    summary: result.stats, detail: more?.stats, omittedItems, omittedEvidence: more?.view.omittedEvidence,
    omittedPaths: more?.view.omittedPaths,
    members: members.map(m => [m.name, m.revision.commit, m.revision.dirty, Boolean(m.mapRevision)]),
    items: items.map(i => ({
      member: name(i.target.memberId), reason: i.reason, reach: i.reach,
      reads: [...new Set(i.suggestedReads.map(r => name(r.memberId) + "/" + r.path))],
    })),
    evidence: evidence.map(e => [e.kind, e.freshness]),
    coverage: coverage.map(c => [c.stage, c.status, c.code, c.memberId ? name(c.memberId) : null]),
  };
}

async function run() {
  const [mode, id, arm, phase, ...extra] = process.argv.slice(2);
  if (mode === "--serve" && id) return serve(id);
  if (mode === "--progressive-offline" && !id) return offlineProgressive();
  if (mode === "--progressive-smoke" && !id) return smoke();
  if (mode === "--progressive-live") return liveProgressive(process.argv.slice(3));
  if (mode === "--progressive-score" && !id) return scoreProgressive();
  if (mode === "--progressive-plan" && !arm) {
    for (const c of plan(Number(id ?? 3))) console.log("--progressive-live", c.spec.id, c.arm, c.phase, c.inventory, c.repetition);
    return;
  }
  if (mode === "--score") return summarize(id ?? "bench/workspace-impact/trials.jsonl");
  if (mode === "--live") {
    if (process.env.CI) throw new Error("Live study disabled in CI.");
    const spec = cases.find(c => c.id === id);
    if (!spec || (arm !== "A" && arm !== "B") || (phase !== "cold" && phase !== "warm") || extra.length) {
      throw new Error("Expected --live <catalog|fares|dispatch> <A|B> <cold|warm>");
    }
    const f = await materialize(spec);
    try {
      if (!isDeepStrictEqual(f.pins, gold[spec.id].pins)) throw new Error("Git fixture drift.");
      await live(spec, f, arm, phase);
    } finally {
      await f.dispose();
    }
    return;
  }
  if (mode !== undefined && mode !== "--offline") throw new Error("Use --offline, --score or --live.");
  const rows = [];
  for (const spec of cases) {
    await checkWitnesses(spec);
    for (const budget of Object.keys(budgets) as Budget[]) {
      const f = await materialize(spec);
      try {
        if (!isDeepStrictEqual(f.pins, gold[spec.id].pins)) throw new Error("Git fixture drift.");
        for (const phase of ["cold", "warm"]) {
          const row = replay(spec, f, budget, phase);
          console.log(spec.id, budget, phase, row.summary.ms, row.detail?.ms, row.items.length, row.omittedItems);
          rows.push(row);
        }
      } finally {
        await f.dispose();
      }
    }
  }
  await mkdir(output, { recursive: true });
  await writeFile(join(output, "offline.jsonl"), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
