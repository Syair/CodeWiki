/** Run explicitly: pnpm exec tsx scripts/planning-decision-eval.ts --live --out <local-dir>.
 * Uses synthetic source only; fixed fixtures, cache bypass, alternating Scout order, no wiki writes.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { resolveAgent } from "@/lib/agents/resolve";
import { decorateAgent, type AgentResult } from "@/lib/agents/agent";
import { resolveDecisionProvider } from "@/lib/decisions/resolve";
import { DEFAULT_DECISION_SETTINGS } from "@/lib/decisions/settings";
import { evaluateDecisionChoices } from "@/lib/decisions/choices";
import { buildFrontierDecisionRequest, compareFrontierAliases } from "@/lib/wiki/planning/frontier-update";
import { buildScoutPrompt, proposeSliceScout } from "@/lib/wiki/planning/scout-run";
import { prepareScoutContext } from "@/lib/wiki/planning/scout-context-decisions";
import { sha256Hex } from "@/lib/util/hash";
import { fixturePairs, fixtureSlice, frontierCases, sourceFiles } from "./planning-decision-fixture";

async function main() {
  const args = process.argv.slice(2);
  const outArg = args[args.indexOf("--out") + 1];
  if (!args.includes("--live")) {
    console.log(JSON.stringify({ dryRun: true, frontierCases: frontierCases.length, rounds: 3,
      scoutTrials: 6, source: "authored synthetic fixture", expectedCalls: "3 Jev frontier + 3 Sol frontier + 3 Jev context + 6 Sol Scout (validation retries possible)" }));
    return;
  }
  if (!args.includes("--out") || !outArg || outArg.startsWith("--")) throw new Error("Specify --out");
  const out = resolve(outArg); await mkdir(out, { recursive: true });
  const resultPath = join(out, "results.json");
  try { await readFile(resultPath); throw new Error("Results already exist; use a fresh output directory to avoid duplicate paid runs"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const cwd = join(out, "synthetic-repo"); await mkdir(cwd, { recursive: true });
  for (const [name, body] of Object.entries(sourceFiles)) {
    const path = join(cwd, name); await mkdir(dirname(path), { recursive: true }); await writeFile(path, body);
  }
  await writeFile(join(cwd, "AGENTS.md"), "This is a synthetic benchmark. Read only the scoped source files supplied in the task. Do not write files, use network tools, or inspect other workspaces. Return only the requested JSON.\n");
  execFileSync("git", ["init", "--quiet", cwd]);
  const settings = { ...DEFAULT_DECISION_SETTINGS, tasks: { consolidation: "off" as const,
    frontierAlias: "shadow" as const, scoutContext: "active" as const } };
  const provider = await resolveDecisionProvider(settings);
  if (!provider) throw new Error("Configure the decision provider credential first");
  const resolved = await resolveAgent({ agentId: "codex", model: "gpt-5.6-sol", effort: "medium",
    policy: { capacityKey: "planning-decision-evaluation", capacityLimit: 1 } });
  if (!resolved.ok) throw new Error(resolved.message);
  const pairs = fixturePairs(); const slice = fixtureSlice();
  const diagnostics: { code: number | null; header: string[]; tokenSummary: string | null; execMarkers: number; usage?: AgentResult["usage"] }[] = [];
  const agent = decorateAgent(resolved.agent, async (prompt, options) => {
    const result = await resolved.agent.invoke(prompt, { ...options, cwd });
    const stderr = result.stderr ?? "";
    diagnostics.push({ code: result.code, header: stderr.split(/\r?\n/).filter((line) => /^(model:|provider:|reasoning effort:)/.test(line)),
      tokenSummary: stderr.match(/tokens used\s*[\r\n]+[\d,]+/)?.[0] ?? null,
      execMarkers: (stderr.match(/^exec\r?$/gm) ?? []).length, usage: result.usage });
    return result;
  });
  const manifest = { createdAt: new Date().toISOString(), source: "synthetic", labels: "predeclared fixture expectations, not human-reviewed gold",
    model: agent.model, effort: agent.effort, decisionModel: provider.model,
    fixtureHash: sha256Hex(JSON.stringify({ frontierCases, slice, sourceFiles })), frontierCases, slice,
    limitations: ["Small synthetic sample; not production accuracy or end-to-end Planning performance.",
      "CLI token summary is not a reliable input/output breakdown; exec markers are observations, not complete tool telemetry.",
      "Scout cache bypassed. Alternating order cannot eliminate provider caching or load variance."] };
  await writeFile(join(out, "manifest.json"), JSON.stringify(manifest, null, 2));
  const runs: unknown[] = [];
  const save = async () => { await writeFile(resultPath, JSON.stringify({ manifest, runs, diagnostics }, null, 2)); };
  for (let round = 1; round <= 3; round++) {
    const before = diagnostics.length;
    let baselineMs = 0;
    const [jev, sol] = await Promise.all([
      evaluateDecisionChoices({ task: "frontierAlias", settings, request: buildFrontierDecisionRequest(pairs), provider }),
      (async () => { const start = Date.now(); const answer = await compareFrontierAliases({ pairs, agent, signal: AbortSignal.timeout(180_000) }); baselineMs = Date.now() - start; return answer; })(),
    ]);
    const rows = frontierCases.map((fixture, i) => ({ expected: fixture.expected, raw: jev.raw[`P${i}`], accepted: jev.accepted[`P${i}`] ?? null,
      solSame: sol.ok ? sol.matches.some((m) => m.aId === pairs[i].a.id && m.bId === pairs[i].b.id) : null }));
    // Finalize the intermediate decision-pass report against the observed baseline.
    jev.report.baseline = sol.ok ? "completed" : "failed";
    jev.report.baselineAgent = agent.id; jev.report.baselineModel = agent.model ?? undefined;
    jev.report.baselineEffort = agent.effort ?? undefined;
    jev.report.totalMs = Math.max(baselineMs, jev.report.decisionMs);
    if (sol.ok) {
      const rawCompared = rows.filter((row) => row.raw && row.raw !== "insufficient_evidence");
      const gated = rows.filter((row) => row.accepted !== null);
      jev.report.rawCompared = rawCompared.length;
      jev.report.rawDisagreements = rawCompared.filter((row) => (row.raw === "same") !== row.solSame).length;
      jev.report.compared = gated.length;
      jev.report.disagreements = gated.filter((row) => (row.accepted === "same") !== row.solSame).length;
    }
    runs.push({ kind: "frontier", round, baselineMs, baselineOk: sol.ok, decision: jev.report, rows, diagnostics: diagnostics.slice(before) });
    await save(); console.log(JSON.stringify({ event: "frontier", round, baselineMs, jevMs: jev.report.decisionMs, accepted: jev.report.accepted,
      unsafeAcceptedSame: rows.filter((r) => r.accepted === "same" && r.expected !== "same").length }));
    if (!sol.ok) throw new Error("Baseline failed; inspect saved results before continuing");
    const selection = await prepareScoutContext({ slice, settings, provider });
    for (const mode of round % 2 ? ["original", "selected"] : ["selected", "original"]) {
      const selected = mode === "selected" ? selection.slice : slice;
      const beforeScout = diagnostics.length; const start = Date.now();
      const outcome = await proposeSliceScout({ slice: selected, contextPrepared: true, agent, cwd, signal: AbortSignal.timeout(180_000), maxAttempts: 2 });
      const ms = Date.now() - start;
      const addressed = outcome.ok ? [...new Set(outcome.result.candidates.flatMap((p) => p.seed_gaps_addressed))] : [];
      const missingTargets = slice.seedGaps.filter((path) => !addressed.includes(path));
      runs.push({ kind: "scout", round, mode, ms, withSelectorMs: ms + (mode === "selected" ? selection.report?.decisionMs ?? 0 : 0),
        promptChars: buildScoutPrompt({ slice: selected }).length, selection: selection.report, missingTargets,
        outcome, diagnostics: diagnostics.slice(beforeScout) });
      await save(); console.log(JSON.stringify({ event: "scout", round, mode, ms, ok: outcome.ok, missingTargets }));
      if (!outcome.ok) throw new Error("Scout failed; inspect saved results before continuing");
    }
  }
  await writeFile(join(out, "complete.json"), JSON.stringify({ completedAt: new Date().toISOString(), trials: runs.length }));
}
main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : "Evaluation failed"); process.exitCode = 1; });
