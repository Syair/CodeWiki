import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { checks } from "./experiment-gold";
import { arms, effort, liveOutput, model, plan, slot } from "./experiment-live";
import { parseAnswer, scoreChecks } from "./score";
import { strata } from "./scenarios";
import { maxCalls, type Arm } from "./tools";

const measure = z.number().nonnegative();
const routing = z.object({
  selected: z.string(), reason: z.string().optional(), status: z.string().optional(),
  targets: z.array(z.string()).optional(), gaps: z.array(z.unknown()).optional(), omitted: z.unknown().optional(),
});
const trial = z.object({
  schema: z.literal("workspace-impact-progressive/live-1"), label: z.string(),
  case: z.enum(Object.keys(checks) as [keyof typeof checks, ...(keyof typeof checks)[]]),
  arm: z.enum(arms), phase: z.enum(["cold", "warm"]), inventory: z.enum(["listed", "open"]),
  repetition: z.number().int().min(1).max(20), maxCalls: z.literal(maxCalls),
  model: z.literal(model), effort: z.literal(effort), cliVersion: z.string().optional(),
  resolved: z.array(z.string()).optional(), machine: z.record(z.string(), z.unknown()),
  change: z.string().optional(), snapshot: z.string().optional(),
  prepMs: measure.optional(), elapsedMs: measure.optional(), priming: z.object({ ms: measure }).nullish(),
  estimateUsd: measure.optional(), turns: measure.optional(), timedOut: z.boolean().optional(),
  status: z.enum(["reserved", "setup-failed", "failed", "success"]), exit: z.number().int().nullish(),
  initial: z.object({ tool: z.enum(["hint", "summary"]), routing, stats: z.object({ viewBytes: measure }).optional() }).nullish(),
  overhead: z.object({ systemBytes: measure, promptBytes: measure, toolListBytes: measure, instructionBytes: measure }).optional(),
  calls: z.array(z.object({
    tool: z.enum(["read", "list", "find", "detail", "hint", "expand"]),
    error: z.boolean(), failure: z.string().optional(), input: z.array(z.string()), routing: routing.optional(),
    ms: measure.optional(), bytes: measure.optional(),
  })).default([]),
  usage: z.object({
    input_tokens: measure, cache_creation_input_tokens: measure, cache_read_input_tokens: measure, output_tokens: measure,
  }).optional().catch(undefined),
  answer: z.string().optional(),
});
const review = z.strictObject({ edits: z.boolean(), tests: z.boolean() });
type Review = z.infer<typeof review>;
const empty = '{"impacts":[],"gaps":[]}';
const labels = new Map(plan(20).map(c => [slot(c), c]));

export function assess(raw: unknown, manual?: Review) {
  const row = trial.parse(raw);
  const expected = labels.get(row.label);
  if (!expected || expected.arm !== row.arm || expected.spec.id !== row.case || expected.inventory !== row.inventory ||
    expected.phase !== row.phase || expected.repetition !== row.repetition) throw new Error("Condition mismatch: " + row.label);
  const truth = checks[row.case];
  const automatic = row.arm === "B" ? "summary" : row.arm === "C" ? "hint" : undefined;
  const successes = row.calls.filter(c => !c.error);
  const hints = successes.filter(c => c.tool === "hint");
  const expansions = successes.filter(c => c.tool === "expand" || c.tool === "detail");
  const valid = row.status === "success" && !row.timedOut && row.exit === 0 && row.usage && row.elapsedMs !== undefined &&
    row.snapshot && row.change && row.cliVersion && Object.keys(row.machine).length && row.prepMs !== undefined &&
    row.resolved?.length === 1 && row.resolved[0] === model &&
    row.initial?.tool === automatic && Boolean(row.priming) === (row.phase === "warm" && !!automatic) &&
    (!row.initial || row.initial.routing.selected === (row.arm === "B" ? "full" : "hint")) &&
    hints.length <= 1 && expansions.length <= 2 && (!expansions.length || row.arm !== "D" ||
      (hints[0]?.routing?.selected === "hint" && successes.indexOf(hints[0]) < successes.indexOf(expansions[0]))) &&
    row.calls.length + Number(!!row.initial) <= maxCalls && !row.calls.some(c => c.failure === "budget") &&
    successes.some(c => c.tool === "read") && successes.every(c => {
      if (c.tool === "hint") return row.arm === "D";
      if (c.tool === "expand") return row.arm === "C" || row.arm === "D";
      if (c.tool === "detail") return row.arm === "B";
      if (c.tool === "list") return row.inventory === "open";
      return true;
    });
  let status: string = row.status;
  let answer = empty;
  if (row.status === "success") {
    if (!valid) status = "invalid-condition";
    else {
      try {
        parseAnswer(row.answer ?? "");
        answer = row.answer!;
      } catch {
        status = "invalid-answer";
      }
    }
  }
  const counts = scoreChecks(truth, answer);
  const calls = successes.flatMap(c => c.tool === "read" ? c.input : []);
  const index = successes.findIndex(c => c.tool === "hint");
  const lead = row.initial?.routing ?? successes[index]?.routing;
  const targets = new Set(lead?.targets ?? []);
  const after = successes.slice(index + 1);
  const useful = after.some(c => c.tool === "read" && c.input.some(path => targets.has(path) &&
    truth.some(w => w.file === path && w.reach !== "negative")));
  const fallback = !!lead && after.some(c => c.tool === "find" || c.tool === "read" && c.input.some(path => !targets.has(path)));
  const u = row.usage;
  const tokens = u ? u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens + u.output_tokens : null;
  const ok = status === "success";
  const misses = counts.all.missed;
  const errors = row.calls.filter(c => c.error);
  const behavior = ok && manual ? manual.edits && manual.tests : null;
  const gaps = ok ? parseAnswer(answer).gaps.length : null;
  const environment = JSON.stringify([Object.entries(row.machine).sort(([a], [b]) => a.localeCompare(b)), row.cliVersion]);
  return {
    label: row.label, arm: row.arm, change: row.case, phase: row.phase, inventory: row.inventory,
    repetition: row.repetition, stratum: strata[row.case], status, ok, timedOut: !!row.timedOut, gaps,
    pair: [row.case, row.inventory, row.phase, row.repetition].join("-"),
    // The original three changes and the local control form the small cohort.
    // All five-member and larger scenarios here exercise a complex workload.
    cohort: expected.spec.repos.length < 5 ? "small" : "complex",
    environment, identity: JSON.stringify([environment, row.change, row.snapshot]),
    tokens, usage: row.usage, elapsedMs: row.elapsedMs ?? null, estimateUsd: row.estimateUsd ?? null,
    loadedMs: (row.prepMs ?? 0) + (row.priming?.ms ?? 0) + (row.elapsedMs ?? 0),
    calls: row.calls.length + Number(!!row.initial), reads: calls.length, unique: new Set(calls).size,
    searches: successes.filter(c => c.tool === "find").length, turns: row.turns ?? null,
    mode: lead?.selected ?? "independent", reason: lead?.reason, hint: lead?.selected === "hint", useful, fallback,
    hintAttempts: Number(row.initial?.tool === "hint") + row.calls.filter(c => c.tool === "hint").length,
    expansionAttempts: row.calls.filter(c => c.tool === "expand" || c.tool === "detail").length,
    clientBytes: row.overhead, initialBytes: row.initial?.stats?.viewBytes, coverageGaps: lead?.gaps?.length,
    returnedBytes: row.calls.reduce((n, c) => n + (c.bytes ?? 0), 0), omissions: lead?.omitted,
    expansions: expansions.length, repeatReads: calls.length - new Set(calls).size,
    toolErrors: errors.length, repeats: errors.filter(c => c.failure === "repeat").length,
    budget: errors.some(c => c.failure === "budget"), behavior,
    ...counts, highMisses: misses.filter(m => m.severity === "high").length,
    wrongReach: counts.direct.missed.concat(counts.indirect.missed)
      .filter(w => !misses.some(m => m.file === w.file)).length,
    negatives: truth.filter(w => w.reach === "negative" && counts.all.extra.includes(w.file)).length,
    directAnchors: truth.filter(w => w.reach === "direct" && targets.has(w.file)).length,
    indirectAnchors: truth.filter(w => w.reach === "indirect" && targets.has(w.file)).length,
  };
}

type Row = ReturnType<typeof assess>;
const sum = (rows: Row[], get: (row: Row) => number) => rows.reduce((n, row) => n + get(row), 0);
const divide = (n: number, d: number) => d ? n / d : null;
function performanceOf(rows: Row[]) {
  function quality(reach: "direct" | "indirect") {
    const tp = sum(rows, row => row[reach].tp);
    const fp = sum(rows, row => row[reach].extra.length);
    const fn = sum(rows, row => row[reach].missed.length);
    return { tp, fp, fn, precision: divide(tp, tp + fp), recall: divide(tp, tp + fn) };
  }
  return {
    runs: rows.length, direct: quality("direct"), indirect: quality("indirect"),
    wrongReach: sum(rows, r => r.wrongReach), timedOut: rows.filter(r => r.timedOut).length,
    reportedGaps: sum(rows, r => r.gaps ?? 0), toolErrors: sum(rows, r => r.toolErrors),
    reads: sum(rows, r => r.reads), repeatReads: sum(rows, r => r.repeatReads), searches: sum(rows, r => r.searches),
    highMisses: sum(rows, r => r.highMisses), negativeClaims: sum(rows, r => r.negatives),
    tokensObserved: sum(rows, r => r.tokens ?? 0), missingUsage: rows.filter(r => r.tokens === null).length,
    ordinaryInput: sum(rows, r => r.usage?.input_tokens ?? 0),
    cacheCreation: sum(rows, r => r.usage?.cache_creation_input_tokens ?? 0),
    cacheRead: sum(rows, r => r.usage?.cache_read_input_tokens ?? 0),
    output: sum(rows, r => r.usage?.output_tokens ?? 0),
    returnedBytes: sum(rows, r => r.returnedBytes), initialBytes: sum(rows, r => r.initialBytes ?? 0),
    elapsedMsObserved: sum(rows, r => r.elapsedMs ?? 0), loadedMsObserved: sum(rows, r => r.loadedMs),
    usdObserved: sum(rows, r => r.estimateUsd ?? 0), calls: sum(rows, r => r.calls),
    hints: rows.filter(r => r.hint).length, usefulHints: rows.filter(r => r.hint && r.useful).length,
    hintAttempts: sum(rows, r => r.hintAttempts), expansionAttempts: sum(rows, r => r.expansionAttempts),
    repeatedCallsRefused: sum(rows, r => r.repeats), exhausted: rows.filter(r => r.budget).length,
    fallback: rows.filter(r => r.fallback).length, expansions: sum(rows, r => r.expansions),
    testAndEditReview: rows.filter(r => r.behavior === true).length,
    unreviewed: rows.filter(r => r.behavior === null).length,
  };
}

function groupBy<T>(rows: T[], key: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const group = groups.get(k) ?? [];
    group.push(row);
    groups.set(k, group);
  }
  return groups;
}

function compare(pairs: Row[][], baseline: Arm, treatment: Arm) {
  const a = pairs.map(group => group.find(r => r.arm === baseline)!);
  const b = pairs.map(group => group.find(r => r.arm === treatment)!);
  const changes = new Set(a.map(row => row.change)).size;
  const diff = (x: number | null, y: number | null) => x === null || y === null ? null : y - x;
  const metrics = (left: Row[], right: Row[]) => {
    const x = performanceOf(left);
    const y = performanceOf(right);
    return [
      divide(y.tokensObserved, x.tokensObserved), divide(y.elapsedMsObserved, x.elapsedMsObserved),
      diff(x.direct.recall, y.direct.recall), diff(x.indirect.recall, y.indirect.recall),
      x.unreviewed || y.unreviewed ? null : diff(divide(x.testAndEditReview, x.runs), divide(y.testAndEditReview, y.runs)),
    ];
  };
  const names = ["tokenRatio", "elapsedRatio", "directRecallDelta", "indirectRecallDelta", "behaviorDelta"];
  const estimate = metrics(a, b);
  // Sample changes with replacement. Every repetition of one change stays in its cluster.
  const clusters = [...groupBy(pairs, pair => pair[0].change).values()];
  const samples: (number | null)[][] = [];
  if (changes >= 30) {
    let seed = 310;
    const draw = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 2 ** 32;
    for (let i = 0; i < 2000; i++) {
      const picked = clusters.flatMap(() => clusters[Math.floor(draw() * clusters.length)]);
      samples.push(metrics(picked.map(g => g.find(r => r.arm === baseline)!), picked.map(g => g.find(r => r.arm === treatment)!)));
    }
  }
  return {
    treatment, baseline, changes, pairs: pairs.length, metrics: Object.fromEntries(names.map((name, i) => {
      const values = samples.map(s => s[i]).filter((v): v is number => v !== null).sort((x, y) => x - y);
      // One-sided bounds are exploratory and require every resample to have a denominator.
      return [name, { estimate: estimate[i], oneSided95: values.length === 2000
        ? values[Math.floor(values.length * (i < 2 ? 0.95 : 0.05))] : null }];
    })),
  };
}

export function aggregate(rows: Row[]) {
  if (new Set(rows.map(r => r.label)).size !== rows.length) throw new Error("Duplicate trial");
  const byArm = groupBy(rows, r => [r.inventory, r.phase, r.stratum, r.arm].join("/"));
  const pairs = [...groupBy(rows, r => r.pair).values()];
  const complete = pairs.filter(group => group.length === 4 && group.every(r => r.ok) &&
    new Set(group.map(r => r.identity)).size === 1);
  const comparable = groupBy(complete, group => [group[0].inventory, group[0].phase, group[0].stratum].join("/"));
  const cohorts = groupBy(complete, group => [group[0].inventory, group[0].phase, group[0].cohort].join("/"));
  const withheld: string[] = [];
  function estimates(groups: Map<string, Row[][]>) {
    return Object.fromEntries([...groups].filter(([label, group]) => {
      // Matching four arms is necessary but insufficient. Never pool across
      // CLI/hardware drift or count a changed snapshot as another repetition.
      const perChange = groupBy(group, g => g[0].change);
      const consistent = new Set(group.map(g => g[0].environment)).size === 1 &&
        [...perChange.values()].every(reps => new Set(reps.map(g => g[0].identity)).size === 1);
      if (!consistent) withheld.push(label);
      return consistent;
    }).map(([label, group]) => [label, [
      compare(group, "A", "D"), compare(group, "B", "D"), compare(group, "B", "C"), compare(group, "C", "D"),
    ]]));
  }
  return {
    observed: Object.fromEntries([...byArm].map(([label, group]) => [label, {
      successful: performanceOf(group.filter(r => r.ok)), failures: group.filter(r => !r.ok).map(r => [r.label, r.status]),
      failureAsMiss: performanceOf(group),
    }])),
    incompleteOrFailed: pairs.filter(g => !complete.includes(g)).map(g => g[0].pair),
    matched: estimates(comparable), matchedByWorkload: estimates(cohorts), withheld,
    retrospectiveRegret: complete.map(group => {
      const qualified = group.filter(r => r.behavior && !r.gaps && !r.direct.missed.length && !r.indirect.missed.length &&
        !r.direct.extra.length && !r.indirect.extra.length);
      const adaptive = group.find(r => r.arm === "D")!;
      return { pair: adaptive.pair, extraTokens: qualified.includes(adaptive)
        ? adaptive.tokens! - Math.min(...qualified.map(r => r.tokens!)) : null };
    }),
  };
}

export async function scoreProgressive() {
  const names = await readdir(liveOutput).catch(error => {
    if (error.code === "ENOENT") return [] as string[];
    throw error;
  });
  const reviews = names.includes("reviews.json")
    ? z.record(z.string(), review).parse(JSON.parse(await readFile(join(liveOutput, "reviews.json"), "utf8"))) : {};
  const rows = await Promise.all(names.filter(n => n.endsWith(".json") && n !== "reviews.json").map(async name => {
    const row = JSON.parse(await readFile(join(liveOutput, name), "utf8"));
    if (row.label + ".json" !== name) throw new Error("Mismatched trial filename");
    return assess(row, reviews[row.label]);
  }));
  console.log(JSON.stringify({ results: aggregate(rows), rows }, null, 2));
}
