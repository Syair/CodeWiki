/**
 * Writing benchmark artifacts (COD-205).
 *
 * Three products with three homes, and the privacy boundary is the *file*, not
 * a per-field redaction pass:
 *
 *   - `trials.jsonl` and `aggregate.json` — counts, digests, and bounded
 *     categories only. Committed for a blessed run.
 *   - `report.md` — the human summary. Committed for a blessed run.
 *   - transcripts (prompts, answers, tool results) — the caller's business,
 *     written under a gitignored path and never referenced from the above.
 *
 * Location does the work a field-level redactor would do badly, because a
 * field added later inherits the wrong default. {@link projectTrial} is the
 * belt to that braces: it rebuilds each record field by field, so a future
 * addition to `BenchTrial` cannot reach a committed file until someone adds it
 * here deliberately.
 *
 * This matters beyond this repository. CodeWiki points at any target through
 * `CODEWIKI_TARGET`, so a benchmark may be run against a private codebase — a
 * record that is only safe because "we measure ourselves" is not safe.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type {
  BenchCaseSet,
  BenchTrial,
  CaseAggregate,
  Distribution,
  Observed,
  RunAggregate,
} from "./types";

/** Committed results live here; only a blessed run writes into it. */
export const BLESSED_RESULTS_DIR = join("bench", "results");
/** Harness-development output. Gitignored — a smoke run is not a baseline. */
export const LOCAL_RESULTS_DIR = join("bench", "local");
/**
 * Full exchanges: prompts, answers, provider prose. Opt-in, redacted, and
 * gitignored, always, for every case set.
 */
export const TRANSCRIPTS_DIR = join("bench", "transcripts");
/** Per-trial event traces (COD-209). Gitignored: they name repository paths. */
export const TRACES_DIR = join("bench", "traces");

export function resultsDir(caseSet: BenchCaseSet): string {
  return caseSet === "blessed" ? BLESSED_RESULTS_DIR : LOCAL_RESULTS_DIR;
}

/**
 * A sortable, collision-resistant run id: `bench-<ISO minute>-<suffix>`.
 *
 * Clock and randomness are injected so a test can assert the exact string —
 * an id built from ambient `Date.now()` is untestable and, worse, silently
 * non-reproducible when a run is replayed.
 */
export function newRunId(now: Date, suffix: string): string {
  const stamp = now.toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
  return `bench-${stamp}-${suffix}`;
}

/** Round to 4 decimals so a float's tail cannot make two equal runs differ. */
function num(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function projectObserved<T, U>(
  o: Observed<T>,
  project: (value: T) => U,
): { source: "provider" | "estimated"; value: U } | { source: "unavailable" } {
  return o.source === "unavailable" ? { source: "unavailable" } : { source: o.source, value: project(o.value) };
}

function projectDistribution(d: Distribution): Distribution {
  return { p50: num(d.p50), p95: num(d.p95), mean: num(d.mean) };
}

/**
 * Rebuild one trial as the exact record that may be persisted.
 *
 * Every field is named. Nothing is spread. A `BenchTrial` carries no free text
 * by construction — `failure` is a bounded category and `notes` holds numbers
 * and booleans — and this keeps that true as the type grows.
 */
export function projectTrial(t: BenchTrial): Record<string, unknown> {
  return {
    runId: t.runId,
    caseId: t.caseId,
    workflow: t.workflow,
    trialIndex: t.trialIndex,
    durationMs: t.durationMs,
    success: t.success,
    scores: t.scores
      ? { recall: num(t.scores.recall), precision: num(t.scores.precision), f1: num(t.scores.f1) }
      : null,
    toolRetrieval: projectObserved(t.toolRetrieval, (v) => ({
      recallAt3: num(v.recallAt3),
      recallAt5: num(v.recallAt5),
      reciprocalRank: num(v.reciprocalRank),
    })),
    usage: projectObserved(t.usage, (v) => ({
      inputTokens: v.inputTokens,
      outputTokens: v.outputTokens,
      ...(v.cachedInputTokens === undefined ? {} : { cachedInputTokens: v.cachedInputTokens }),
      ...(v.reasoningTokens === undefined ? {} : { reasoningTokens: v.reasoningTokens }),
    })),
    telemetry: {
      terminalReason: t.telemetry.terminalReason,
      apiRounds: projectObserved(t.telemetry.apiRounds, (v) => v),
      toolCalls: projectObserved(t.telemetry.toolCalls, (v) => ({ ...v })),
      retries: projectObserved(t.telemetry.retries, (v) => v),
    },
    failure: t.failure,
    notes: {
      ...(t.notes.degraded === undefined ? {} : { degraded: t.notes.degraded }),
      ...(t.notes.unverifiedQuotes === undefined ? {} : { unverifiedQuotes: t.notes.unverifiedQuotes }),
      ...(t.notes.validationAttempt === undefined ? {} : { validationAttempt: t.notes.validationAttempt }),
      ...(t.notes.falsePositivePages === undefined ? {} : { falsePositivePages: t.notes.falsePositivePages }),
    },
  };
}

export function toJsonl(trials: readonly BenchTrial[]): string {
  return trials.map((t) => JSON.stringify(projectTrial(t))).join("\n") + "\n";
}

/* ------------------------------------------------------------------ */
/* Report                                                              */
/* ------------------------------------------------------------------ */

function dist(d: Distribution): string {
  return `${num(d.p50)} / ${num(d.p95)}`;
}

function observedDist(o: Observed<Distribution>): string {
  if (o.source === "unavailable") return "unavailable";
  const rendered = dist(projectDistribution(o.value));
  return o.source === "estimated" ? `${rendered} (est.)` : rendered;
}

function caseRow(c: CaseAggregate): string {
  const scores = c.scores
    ? `${num(c.scores.recall.p50)} / ${num(c.scores.precision.p50)}`
    : "—";
  return [
    c.caseId,
    c.workflow,
    c.n,
    num(c.successRate),
    scores,
    observedDist(c.efficiency.apiRounds),
    observedDist(c.retrieval.recallAt5),
    dist(c.efficiency.durationMs),
  ]
    .map(String)
    .join(" | ");
}

/**
 * Render the human-readable summary.
 *
 * Percentiles are printed as `p50 / p95` rather than a single number: the p95
 * is where a pathological run shows up, and a report that hides it invites the
 * best-of-N reading this whole design refuses.
 */
export function renderReport(run: RunAggregate): string {
  const { treatment, environment } = run.fingerprint;
  const lines = [
    `# Benchmark run \`${run.runId}\``,
    "",
    "## Treatment",
    "",
    `- agent: \`${treatment.agent.id}\` · model \`${treatment.agent.model ?? "—"}\` · effort \`${treatment.agent.effort ?? "—"}\` · transport \`${treatment.agent.transport}\``,
    `- prompt templates: \`${treatment.promptTemplateDigest}\``,
    `- repository tools: \`${treatment.repositoryTools ?? "baseline"}\``,
    `- evidence pack: ${
      treatment.evidence
        ? `\`v${treatment.evidence.version}\` · ${treatment.evidence.budgetTokens} tokens · ${treatment.evidence.retrieval} · ${treatment.evidence.overflow} · ${treatment.evidence.workflows.join(", ")}`
        : "`none`"
    }`,
    `- diff Page selection: ${
      treatment.impact
        ? `impact \`v${treatment.impact.version}\` · ${treatment.impact.preset} · ${treatment.impact.policy.mode} · ${treatment.impact.policy.propagation} · depth ${treatment.impact.policy.depth} · dependencies ${treatment.impact.policy.dependencies}`
        : "`drift check`"
    }`,
    `- Ask routing: ${
      treatment.routing
        ? `\`v${treatment.routing.version}\` · ${treatment.routing.routed.model ?? "—"}/${treatment.routing.routed.effort ?? "—"} for ${treatment.routing.policy.routedKinds.join(", ")}, else ${treatment.routing.fallback.model ?? "—"}/${treatment.routing.fallback.effort ?? "—"}`
        : "`off`"
    }`,
    `- codewiki: \`${treatment.codewikiSha ?? "—"}\``,
    "",
    "## Environment",
    "",
    `- manifest: \`${environment.manifestDigest}\``,
    `- case set: \`${environment.caseSet}\` · scorer v${environment.scorerVersion} · ${environment.trials} trials`,
    "",
    "## Cases",
    "",
    "case | workflow | n | success | recall/precision (p50) | rounds (p50/p95) | read R@5 (p50/p95) | ms (p50/p95)",
    "--- | --- | --- | --- | --- | --- | --- | ---",
    ...run.cases.map(caseRow),
    "",
  ];

  const failures = run.cases.flatMap((c) =>
    Object.entries(c.failures).map(([category, count]) => `- \`${category}\` × ${count} (${c.caseId})`),
  );
  if (failures.length) lines.push("## Failures", "", ...failures, "");

  if (environment.caseSet === "smoke") {
    lines.push(
      "> Smoke run — one case per workflow. This measures variance, not coverage,",
      "> and is not a baseline.",
      "",
    );
  }

  return lines.join("\n");
}

/* ------------------------------------------------------------------ */
/* Writing                                                             */
/* ------------------------------------------------------------------ */

export type WrittenRun = {
  dir: string;
  trialsPath: string;
  aggregatePath: string;
  reportPath: string;
};

export async function writeRunArtifacts(
  repoRoot: string,
  run: RunAggregate,
  trials: readonly BenchTrial[],
  /** `local`: a partial run, which is never a baseline whatever its set. */
  opts: { local?: boolean } = {},
): Promise<WrittenRun> {
  const base = opts.local ? LOCAL_RESULTS_DIR : resultsDir(run.fingerprint.environment.caseSet);
  const dir = join(repoRoot, base, run.runId);
  await mkdir(dir, { recursive: true });

  const trialsPath = join(dir, "trials.jsonl");
  const aggregatePath = join(dir, "aggregate.json");
  const reportPath = join(dir, "report.md");

  await writeFile(trialsPath, toJsonl(trials), "utf8");
  await writeFile(aggregatePath, `${JSON.stringify(run, null, 2)}\n`, "utf8");
  await writeFile(reportPath, renderReport(run), "utf8");

  return { dir, trialsPath, aggregatePath, reportPath };
}
