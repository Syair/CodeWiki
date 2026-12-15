import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { arch, cpus, platform, release, totalmem } from "node:os";
import { join } from "node:path";
import { prepareScenario, type ExperimentFixture } from "./experiment-fixture";
import { compact, summary } from "./impact";
import { runReader, shared, system } from "./live";
import { checkPins, experimentOutput } from "./offline";
import { scenarios, strata, type Scenario } from "./scenarios";
import { hintMetrics, maxCalls, studyToolList, type Access, type Arm, type Inventory } from "./tools";

export const liveOutput = join(experimentOutput, "trials");
export const arms = ["A", "B", "C", "D"] as const;
export const model = "claude-sonnet-5-5";
export const effort = "low";
export type Condition = { spec: Scenario; arm: Arm; phase: "cold" | "warm"; inventory: Inventory; repetition: number };

export function plan(repetitions: number) {
  if (!Number.isInteger(repetitions) || repetitions < 1 || repetitions > 20) throw new Error("Use 1–20 repetitions.");
  const conditions: Condition[] = [];
  for (let repetition = 1; repetition <= repetitions; repetition++) {
    for (const inventory of ["listed", "open"] as const) for (const phase of ["cold", "warm"] as const) {
      for (const [i, spec] of scenarios.entries()) {
        const offset = i + repetition - 1 + Number(phase === "warm") + 2 * Number(inventory === "open");
        for (let j = 0; j < arms.length; j++) {
          conditions.push({ spec, arm: arms[(j + offset) % arms.length], phase, inventory, repetition });
        }
      }
    }
  }
  return conditions;
}

export function slot({ spec, arm, phase, inventory, repetition }: Condition) {
  return [spec.id, arm, phase, inventory, repetition].join("-");
}

const guidance: Record<Arm, string> = {
  A: "Explore the repositories independently.",
  B: "A summary used one call. Inspect coverage. Expand selected detail only if useful.",
  C: "A hint used one call. Expand selected ids only if anchors are insufficient.",
  D: "You may use hint once for public contracts or unknown consumers. For known local changes read source directly. Expand only if needed.",
};

export function experimentPrompt(
  { spec, arm, inventory }: Condition, f: Pick<ExperimentFixture, "files" | "diff">, initial?: object,
) {
  const instruction = guidance[arm];
  const common = [
    shared, "Search beyond leads. Verify imports, fields and downstream behavior. Report unresolved scope.",
    "Producer: " + spec.repos[0].name + ". Source is at the " +
      (spec.input === "commits" ? "changed revision." : "base revision."),
    inventory === "listed" ? Object.keys(f.files).sort().join("\n") : "Discover files with list or find.",
    f.diff,
  ].join("\n\n");
  const prompt = [common, instruction, ...(initial ? [JSON.stringify(initial)] : [])].join("\n\n");
  return { prompt, instruction };
}

export async function configureTrial(condition: Condition, f: ExperimentFixture, log: string) {
  const { spec, arm, inventory } = condition;
  const query = { member: f.member, input: f.input };
  const full = arm === "B" ? summary(f, spec, "pilot") : undefined;
  const brief = arm === "C" ? compact(f, query, "hint") : undefined;
  const access: Access = {
    files: f.files, state: f.state, workspace: f.workspace, log, context: full?.context,
    issued: [...(full?.view.items ?? []), ...(full?.view.evidence ?? [])].map(row => row.id),
    experiment: { arm, inventory, initial: brief, query: arm === "D" ? query : undefined },
  };
  const list = await studyToolList(access);
  const { prompt, instruction } = experimentPrompt(condition, f, full?.view ?? brief?.view);
  const initial = full ? {
    tool: "summary", stats: full.stats, routing: {
      selected: "full", omitted: full.view.omittedItems,
      gaps: full.view.coverage.filter(c => !c.status.startsWith("searched")).map(c => c.code),
      targets: full.view.items.flatMap(i => i.suggestedReads.flatMap(r => {
        const member = full.view.members.find(m => m.id === r.memberId);
        return member && r.basis === "current" ? [member.name + "/" + r.path] : [];
      })),
    },
  } : brief ? { tool: "hint", stats: brief.stats, routing: hintMetrics(brief) } : null;
  return {
    access, prompt, tools: list.map(t => t.name), initial,
    overhead: { systemBytes: Buffer.byteLength(system), promptBytes: Buffer.byteLength(prompt),
      instructionBytes: Buffer.byteLength(instruction), toolListBytes: Buffer.byteLength(JSON.stringify(list)) },
  };
}

export async function liveProgressive(args: string[]) {
  if (process.env.CI) throw new Error("Live study disabled in CI.");
  const condition = plan(20).find(c => slot(c) === args.join("-") && args.length === 5);
  if (!condition) throw new Error("Expected --progressive-live <case> <A|B|C|D> <cold|warm> <listed|open> <repetition>");
  const { spec, arm, phase, inventory, repetition } = condition;
  await mkdir(liveOutput, { recursive: true });
  const label = slot(condition);
  const record = join(liveOutput, label + ".json");
  const row: Record<string, unknown> = {
    schema: "workspace-impact-progressive/live-1", label, case: spec.id, arm, inventory, phase, repetition,
    stratum: strata[spec.id], model, effort, maxCalls, status: "reserved",
    machine: { platform: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model,
      cores: cpus().length, memory: totalmem(), node: process.version },
  };
  await writeFile(record, JSON.stringify(row), { flag: "wx" });
  let f: ExperimentFixture | undefined;
  let started: number | undefined;
  const setup = performance.now();
  try {
    const cli = spawnSync("claude", ["--version"], { encoding: "utf8", timeout: 10_000, windowsHide: true });
    if (cli.status !== 0 || !cli.stdout.trim()) throw new Error("Reader CLI unavailable.");
    row.cliVersion = cli.stdout.trim().split(/\s+/)[0];
    f = await prepareScenario(spec);
    checkPins(spec, f);
    const cwd = join(f.root, "reader");
    const config = join(f.root, "access.json");
    const log = join(f.root, "tools.jsonl");
    await mkdir(cwd);
    await writeFile(log, "");
    Object.assign(row, f.basis, { pins: f.pins, prepMs: Math.round(performance.now() - setup), mapMs: f.mapMs });
    row.priming = phase !== "warm" ? null : arm === "B" ? summary(f, spec, "pilot").stats :
      arm === "C" ? compact(f, { member: f.member, input: f.input }, "hint").stats : null;
    started = performance.now();
    const { access, tools, prompt, initial, overhead } = await configureTrial(condition, f, log);
    Object.assign(row, { initial, overhead });
    await writeFile(config, JSON.stringify(access));
    const reader = runReader(cwd, config, tools, prompt, model, effort);
    row.elapsedMs = Math.round(performance.now() - started);
    const calls = (await readFile(log, "utf8")).split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    const timedOut = reader.error && "code" in reader.error && reader.error.code === "ETIMEDOUT";
    Object.assign(row, { calls, exit: reader.status, timedOut: !!timedOut });
    const result = reader.stdout?.trim().startsWith("{") ? JSON.parse(reader.stdout) : {};
    // Store only the requested answer for local manual review. Never persist the CLI transcript.
    const resolved = Object.keys(result.modelUsage ?? {});
    const ok = reader.status === 0 && !reader.error && !result.is_error && result.subtype === "success" &&
      resolved.length === 1 && resolved[0] === model && calls.some(call => !call.error && call.tool === "read") &&
      !calls.some(call => call.failure === "budget");
    Object.assign(row, {
      status: ok ? "success" : "failed", resolved, usage: result.usage,
      turns: result.num_turns, apiMs: result.duration_api_ms, estimateUsd: result.total_cost_usd,
      answer: ok ? result.result : undefined,
    });
  } catch {
    row.status = started === undefined ? "setup-failed" : "failed";
    if (started === undefined) row.prepMs = Math.round(performance.now() - setup);
    else row.elapsedMs ??= Math.round(performance.now() - started);
  } finally {
    await writeFile(record, JSON.stringify(row, null, 2) + "\n");
    await f?.dispose();
  }
  console.log(label, row.status, row.elapsedMs);
  if (row.status !== "success") throw new Error("Failed trial retained for scoring.");
}
