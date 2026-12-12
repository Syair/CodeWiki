import { join } from "node:path";
import { readFile, stat } from "node:fs/promises";
import { z } from "zod";
import { cases } from "./cases";
import { score } from "./score";

const conditions = cases.flatMap(({ id }) => ["cold", "warm"].flatMap(phase =>
  ["A", "B"].map(arm => ({ id, arm, phase, label: [id, phase, arm].join("-") }))));
const metric = z.number().nonnegative();
const trial = z.object({
  label: z.string(), status: z.literal("success"), exit: z.literal(0),
  usage: z.object({
    input_tokens: metric, cache_creation_input_tokens: metric, cache_read_input_tokens: metric, output_tokens: metric,
  }),
  prepMs: metric, mapMs: metric, priming: z.object({ ms: metric }).nullable(),
  estimateUsd: metric, elapsedMs: metric, turns: metric, summary: z.object({ ms: metric }).optional(),
  calls: z.array(z.object({ tool: z.enum(["find", "read", "detail"]), error: z.literal(false) })).min(1), answer: z.string(),
});

export function results(raw: string) {
  const rows = raw.trim().split(/\r?\n/).map(line => trial.parse(JSON.parse(line)));
  const labels = new Set(rows.map(r => r.label));
  if (labels.size !== rows.length || rows.length !== conditions.length) throw new Error("Incomplete or duplicate trials.");
  return conditions.map(({ id, phase, arm, label }) => {
    const row = rows.find(r => r.label === label);
    if (!row || Boolean(row.summary) !== (arm === "B")) throw new Error("Check condition " + label);
    if (Boolean(row.priming) !== (arm === "B" && phase === "warm")) throw new Error("Check priming " + label);
    if (arm === "A" && row.calls.some(call => call.tool === "detail")) throw new Error("Unexpected detail " + label);
    const { usage, calls } = row;
    const input = usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens;
    const output = usage.output_tokens;
    return {
      label, arm, phase, input, output, total: input + output, usd: row.estimateUsd, ms: row.elapsedMs,
      prepMs: row.prepMs, mapMs: row.mapMs, primingMs: row.priming?.ms ?? 0, summaryMs: row.summary?.ms ?? 0,
      turns: row.turns, tools: calls.length + Number(Boolean(row.summary)),
      detail: calls.filter(c => c.tool === "detail").length, ...score(id, row.answer),
    };
  });
}

export async function readResults(path: string) {
  if (!(await stat(path)).isDirectory()) return results(await readFile(path, "utf8"));
  const raw = await Promise.all(conditions.map(async ({ label }) =>
    JSON.stringify(JSON.parse(await readFile(join(path, label + ".json"), "utf8")))));
  return results(raw.join("\n"));
}

export async function summarize(path: string) {
  const rows = await readResults(path);
  console.table(rows.map(r => ({
    label: r.label, input: r.input, output: r.output, turns: r.turns, tools: r.tools, ms: r.ms, usd: r.usd,
    summaryMs: r.summaryMs, primingMs: r.primingMs, prepMs: r.prepMs, mapMs: r.mapMs,
    direct: r.direct.tp, indirect: r.indirect.tp, misses: r.all.missed.map(m => m.file + " (" + m.severity + ")").join(), extra: r.all.extra.join(),
  })));
  for (const arm of ["A", "B"]) {
    const group = rows.filter(r => r.arm === arm);
    const sum = (key: "input" | "output" | "ms" | "usd" | "total" | "turns" | "tools" | "detail") =>
      group.reduce((s, row) => s + row[key], 0);
    console.log({ arm, input: sum("input"), output: sum("output"), tokens: sum("total"), ms: sum("ms"),
      usd: sum("usd"), turns: sum("turns"), tools: sum("tools"), detail: sum("detail") });
    for (const reach of ["direct", "indirect", "all"] as const) {
      const tp = group.reduce((s, r) => s + r[reach].tp, 0);
      const fp = group.reduce((s, r) => s + r[reach].extra.length, 0);
      const fn = group.reduce((s, r) => s + r[reach].missed.length, 0);
      console.log({ arm, reach, tp, fp, fn, precision: tp + fp ? tp / (tp + fp) : null, recall: tp / (tp + fn) });
    }
  }
}
