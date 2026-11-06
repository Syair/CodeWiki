/**
 * Replay Review's candidate discovery (ADR-0070) over confirmed missed-change
 * cases, with no Agent call.
 *
 *   pnpm bench:review                      every case, both arms
 *   pnpm bench:review --case R04           one case
 *   pnpm bench:review --repeat 2           discover twice; ids and order must match
 *   pnpm bench:review --cases <file> --gold <file> --out <dir>
 *   pnpm bench:review --explain deepseek/deepseek-v4-flash/high
 *                                          also explain each arm's top 3 with
 *                                          that Agent (calls a model)
 *
 * Each case pins `before` and `head` as a Review snapshot of this repository
 * (code at each commit, the wiki at `before`) and runs discovery in two arms
 * that differ in one variable: `all` and `no-shared-page`. Order is the same
 * policy in both; the fan-out comparison re-sorts `all` with fan-out added and
 * changes nothing else. The gold file is opened only after every case has
 * been discovered, and only to score. Output goes to stdout and `--out`
 * (bench/local/ by default).
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { z } from "zod";

import { pairArms, scoreDiscovery, summarizeArm, type ReviewCaseScore, type ReviewGoldCase } from "@/lib/bench/review-eval";
import type { Agent } from "@/lib/agents/agent";
import { resolveAgent } from "@/lib/agents/resolve";
import { compareCandidates, discoverCandidates } from "@/lib/review/discover";
import { explainCandidate, type ReviewExplanation } from "@/lib/review/explain";
import { AUTO_EXPLAIN_COUNT } from "@/lib/review/reasons";
import type { ReviewSession } from "@/lib/review/session";
import type { WikiTarget } from "@/lib/wiki/store/target";
import { withReviewSnapshot, type OpenReviewSnapshot } from "@/lib/review/snapshot";
import { REVIEW_POLICY_VERSION, type ReviewCandidate, type ReviewDiscovery } from "@/lib/review/types";

const caseSchema = z.object({
  id: z.string().min(1),
  before: z.string().regex(/^[0-9a-f]{40}$/),
  head: z.string().regex(/^[0-9a-f]{40}$/),
  compare: z.literal("commits"),
  wiki: z.enum(["before", "unavailable"]),
});
const goldSchema = z.object({
  cases: z.array(z.object({ id: z.string(), locations: z.array(z.object({ path: z.string(), symbol: z.string().nullable() })) })),
});

const ARMS = [
  { arm: "all", sources: {} },
  { arm: "no-shared-page", sources: { "shared-page": false } },
] as const;

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** The frozen order with fan-out added after source count: the secondary comparison. */
function withFanOut(list: readonly ReviewCandidate[]): ReviewCandidate[] {
  return [...list].sort((a, b) => compareCandidates(a, b, { fanOut: true }));
}

/** The top of one arm's list, explained by one Agent configuration, in parallel. */
async function explainTop(target: WikiTarget, open: OpenReviewSnapshot, discovery: ReviewDiscovery, agent: Agent): Promise<ReviewExplanation[]> {
  const session: ReviewSession = { id: "bench", target, open, discovery, lastUsed: Date.now(), controllers: new Set(), memo: new Map() };
  return Promise.all(discovery.candidates.slice(0, AUTO_EXPLAIN_COUNT).map((candidate) => explainCandidate({ session, agent, candidate })));
}

const signature = (d: ReviewDiscovery) => d.candidates.map((c) => `${c.id} ${c.unit.key} ${c.sources.join("+")}`).join("\n");

async function main() {
  const repoRoot = process.cwd();
  const casesFile = flag("cases") ?? join("bench", "experiments", "review-v1", "cases.json");
  const goldFile = flag("gold") ?? join("bench", "experiments", "review-v1", "gold.json");
  const only = flag("case");
  const repeat = Math.max(1, Number(flag("repeat") ?? "1"));
  const explainWith = flag("explain");
  const outDir = flag("out") ?? join(repoRoot, "bench", "local", `review-${new Date().toISOString().replace(/[:.]/g, "-")}`);

  const cases = z
    .object({ cases: z.array(caseSchema) })
    .parse(JSON.parse(await readFile(casesFile, "utf8")))
    .cases.filter((c) => !only || c.id === only);
  const target = { cwd: repoRoot, wikiDir: join(repoRoot, ".codewiki") };

  let agent: Agent | null = null;
  if (explainWith) {
    const [agentId, model, effort] = explainWith.split("/");
    const resolved = await resolveAgent({ agentId, model: model || undefined, effort: effort || undefined, policy: { capacityKey: repoRoot } });
    if (!resolved.ok) throw new Error(`cannot resolve Agent "${explainWith}": ${resolved.message}`);
    agent = resolved.agent;
    process.stdout.write(`explaining with ${agent.id} · ${agent.model ?? "default"} · ${agent.effort ?? "default"} (${agent.toolChannel ?? "no"} tool channel)\n`);
  }

  type Run = { id: string; arm: string; ms: number; discovery: ReviewDiscovery; stable: boolean; explanations: ReviewExplanation[] };
  const runs: Run[] = [];
  for (const c of cases) {
    for (const { arm, sources } of ARMS) {
      let first: { ms: number; discovery: ReviewDiscovery } | null = null;
      let stable = true;
      let explanations: ReviewExplanation[] = [];
      for (let i = 0; i < repeat; i++) {
        const t = Date.now();
        const result = await withReviewSnapshot(target, { comparison: "commits", before: c.before, head: c.head }, async (open) => {
          const found = await discoverCandidates(open, { sources });
          const ms = Date.now() - t;
          // Discovery time stops before any Agent call; explanations run once, on the first repeat.
          if (agent && i === 0) explanations = await explainTop(target, open, found, agent);
          return { found, ms };
        });
        if (!first) first = { ms: result.ms, discovery: result.found };
        else if (signature(result.found) !== signature(first.discovery)) stable = false;
      }
      runs.push({ id: c.id, arm, ms: first!.ms, discovery: first!.discovery, stable, explanations });
      process.stdout.write(`${c.id} ${arm}: ${first!.discovery.candidates.length} candidates, ${first!.ms} ms${repeat > 1 ? (stable ? ", stable" : ", UNSTABLE") : ""}\n`);
    }
  }

  // Discovery is done; only now is the gold read.
  const gold = goldSchema.parse(JSON.parse(await readFile(goldFile, "utf8"))).cases as ReviewGoldCase[];
  const goldOf = (id: string) => gold.find((g) => g.id === id) ?? { id, locations: [] };
  const scores: Record<string, ReviewCaseScore[]> = { all: [], "no-shared-page": [], "all-with-fan-out": [] };
  for (const run of runs) {
    scores[run.arm].push(scoreDiscovery(run.arm, run.discovery, goldOf(run.id)));
    if (run.arm === "all") {
      scores["all-with-fan-out"].push(
        scoreDiscovery("all-with-fan-out", { changes: run.discovery.changes, candidates: withFanOut(run.discovery.candidates) }, goldOf(run.id)),
      );
    }
  }
  const summary = Object.fromEntries(Object.entries(scores).map(([arm, list]) => [arm, summarizeArm(list)]));
  const paired = {
    sharedPage: pairArms(scores.all, scores["no-shared-page"]),
    fanOut: pairArms(scores.all, scores["all-with-fan-out"]),
  };

  // Explanation measures (pre-registration): a hit needs a counted gold location in the top 3,
  // and then a reading of whether the explanation names the gold problem, which is left to a person.
  const explanation = agent
    ? runs.map((run) => {
        const score = scores[run.arm].find((s) => s.id === run.id)!;
        const goldInTop = score.locations.filter((l) => !l.inDiff && l.rank !== null && l.rank <= AUTO_EXPLAIN_COUNT).map((l) => l.location);
        const done = run.explanations.flatMap((e) => (e.status === "explained" ? [e] : []));
        return {
          id: run.id,
          arm: run.arm,
          goldInTop,
          hit: goldInTop.length ? "needs a person to read" : 0,
          calls: run.explanations.length,
          failed: run.explanations.length - done.length,
          concreteQuestions: done.filter((e) => e.verdict === "concrete-question").length,
          unverifiedRefs: done.reduce((n, e) => n + [...e.supporting, ...e.against].filter((r) => !r.verified).length, 0),
          refs: done.reduce((n, e) => n + e.supporting.length + e.against.length, 0),
          toolCalls: run.explanations.reduce((n, e) => n + (e.tools?.length ?? 0), 0),
          ms: run.explanations.map((e) => e.ms),
          usage: run.explanations.map((e) => e.usage),
        };
      })
    : null;

  await mkdir(outDir, { recursive: true });
  await writeFile(
    join(outDir, "results.json"),
    JSON.stringify(
      {
        policy: REVIEW_POLICY_VERSION,
        cases: casesFile,
        gold: goldFile,
        repeat,
        stable: runs.every((r) => r.stable),
        summary,
        paired,
        scores,
        timing: runs.map((r) => ({ id: r.id, arm: r.arm, ms: r.ms })),
        sources: runs.map((r) => ({ id: r.id, arm: r.arm, reports: r.discovery.sources })),
        ...(agent ? { agent: { id: agent.id, model: agent.model, effort: agent.effort, toolChannel: agent.toolChannel }, explanation } : {}),
      },
      null,
      2,
    ) + "\n",
  );
  if (agent) {
    const records = runs.map((r) => ({ id: r.id, arm: r.arm, explanations: r.explanations.map((e, i) => ({ rank: i + 1, unit: r.discovery.candidates[i]?.unit.key, ...e })) }));
    await writeFile(join(outDir, "explanations.json"), JSON.stringify(records, null, 1) + "\n");
  }
  for (const run of runs.filter((r) => r.arm === "all")) {
    await writeFile(join(outDir, `${run.id}.candidates.json`), JSON.stringify(run.discovery.candidates, null, 1) + "\n");
  }

  process.stdout.write(`\npolicy ${REVIEW_POLICY_VERSION}; ${cases.length} cases${repeat > 1 ? `; repeat ${repeat}: ${runs.every((r) => r.stable) ? "stable" : "UNSTABLE"}` : ""}\n`);
  for (const s of Object.values(summary)) {
    process.stdout.write(`${s.arm.padEnd(20)} found ${s.found}/${s.countable}  top-${s.k} ${s.foundAtK}/${s.countable}  candidates ${s.candidates.min}..${s.candidates.max} (median ${s.candidates.median})\n`);
  }
  for (const s of scores.all) {
    process.stdout.write(`  ${s.id}: ${s.locations.map((l) => `${l.location.symbol}${l.inDiff ? " (in diff)" : ""} @${l.rank ?? "-"} [${l.sources.join("+")}]`).join(", ")}\n`);
  }
  for (const e of explanation ?? []) {
    process.stdout.write(
      `  explain ${e.id} ${e.arm}: ${e.calls - e.failed}/${e.calls} explained, ${e.concreteQuestions} questions, ${e.unverifiedRefs}/${e.refs} refs unverified, gold in top ${AUTO_EXPLAIN_COUNT}: ${e.goldInTop.length}\n`,
    );
  }
  process.stdout.write(`wrote ${outDir}\n`);
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
