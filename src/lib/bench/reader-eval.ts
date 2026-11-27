/**
 * The Agent reader study (COD-265): one Agent answers questions about how the
 * app behaves for its users, once with the wiki alone and once with the
 * Feature map beside it, from the same anchored worktree. This module is the
 * study's pure half: the case file, the two prompts, the condition's file
 * edits, and the scores. `scripts/bench-reader.ts` runs it.
 *
 * Accuracy is a judge Agent's verdict on each gold fact, because an answer is
 * prose that no keyword list scores fairly. Everything else is counted: the
 * gold files an answer cites, the files its tools read by kind, its time,
 * rounds and tokens. An Agent reader is not a person, and the report says so.
 */

import { z } from "zod";
import { STORED_SHA_PATTERN } from "@/lib/git";
import { mean, percentile } from "./stats";

export const READER_CONDITIONS = ["wiki", "map"] as const;
export type ReaderCondition = (typeof READER_CONDITIONS)[number];

/** What each condition holds, for the report. */
export const CONDITION_WORDS: Record<ReaderCondition, string> = {
  wiki: "the wiki alone: the Feature map file removed and every State chart cut out of its Page",
  map: "the wiki with the Feature map and the State charts inside their Pages",
};

const fact = z.object({ id: z.string().min(1), text: z.string().min(1) });
const readerCaseSchema = z.object({
  id: z.string().min(1),
  chart: z.string().min(1).optional(),
  question: z.string().min(1),
  gold: z.object({
    facts: z.array(fact).min(1),
    evidence: z.object({ required: z.array(z.string().min(1)).min(1), acceptable: z.array(z.string().min(1)).default([]) }),
  }),
});
export const ReaderCasesSchema = z.object({
  version: z.literal(1),
  anchor: z.string().regex(STORED_SHA_PATTERN),
  cases: z.array(readerCaseSchema).min(1),
});
export type ReaderCases = z.infer<typeof ReaderCasesSchema>;
export type ReaderCase = ReaderCases["cases"][number];

/** Where a piece of evidence lives. */
export type EvidenceKind = "source" | "page" | "feature-map" | "other";

/** The kind of a repository path: the Feature map file, a Page, source, or anything else. */
export function evidenceKind(path: string): EvidenceKind {
  const posix = path.replace(/\\/g, "/").replace(/^\.\//, "");
  if (posix === ".codewiki/feature-map.json") return "feature-map";
  if (posix.startsWith(".codewiki/") && posix.endsWith(".mdx")) return "page";
  if (posix.startsWith("src/") || posix.startsWith("bin/") || posix.startsWith("scripts/")) return "source";
  return "other";
}

export const ReaderAnswerSchema = z.object({
  answer: z.string().min(1),
  evidence: z
    .array(
      z.object({
        path: z.string().min(1),
        symbol: z.string().min(1).optional(),
        /** A State chart's id, when the evidence is a chart inside the Page at `path`. */
        chartId: z.string().min(1).optional(),
      }),
    )
    .min(1),
});
export type ReaderAnswer = z.infer<typeof ReaderAnswerSchema>;

/**
 * The reader's prompt, the same in both conditions: it names the Feature map
 * "when present", so the wiki-alone condition differs only in what the
 * worktree holds.
 */
export function readerPrompt(question: string, errors: readonly string[] = []): string {
  const retry =
    errors.length > 0
      ? `\n## Your previous answer was rejected\n\n${errors.map((error) => `- ${error}`).join("\n")}\n`
      : "";
  return `You are answering a question about how the app in this repository behaves for the people who use it. You are in the repository and may read any file in it.

The repository documents itself in \`.codewiki/\`: MDX Pages, and, when present, a Feature map (\`.codewiki/feature-map.json\`) whose Features name what the app does for its users and link the Pages and State charts that explain them. A State chart is a \`<StateChart>\` element inside a Page: the states a user sees, and what moves them between those states. Use whatever helps you answer, and read the source where you need to.

## Question

${question}

## Answer

Answer as the user experiences it: what they see, what they can do, and what can happen. Be specific and complete, in plain sentences. Then list the evidence you relied on: each file by its repository path, with the symbol where one applies, and the chart id where the evidence is a State chart.
${retry}
Respond with only one JSON object:

\`\`\`json
{
  "answer": "…",
  "evidence": [{ "path": "src/…", "symbol": "…" }, { "path": ".codewiki/….mdx", "chartId": "…" }]
}
\`\`\``;
}

export const JudgeVerdictSchema = z.object({
  facts: z.array(z.object({ id: z.string().min(1), stated: z.boolean() })),
});
export type JudgeVerdict = z.infer<typeof JudgeVerdictSchema>;

/** The judge's prompt: one answer against a case's gold facts, nothing else. */
export function judgePrompt(benchCase: ReaderCase, answer: string, errors: readonly string[] = []): string {
  const facts = benchCase.gold.facts.map(({ id, text }) => `- ${id}: ${text}`).join("\n");
  const retry =
    errors.length > 0
      ? `\n## Your previous verdict was rejected\n\n${errors.map((error) => `- ${error}`).join("\n")}\n`
      : "";
  return `You are grading one answer against a list of facts. Do not read any file; judge only the text below.

## Question

${benchCase.question}

## Facts a correct answer states

${facts}

## The answer

${answer}

## Your task

For each fact, say whether the answer states it. A fact is stated when the answer says the same thing in any words, or something that plainly implies it. It is not stated when the answer leaves it out, only hints at it, or says something that contradicts it.
${retry}
Respond with only one JSON object, with every fact id once:

\`\`\`json
{ "facts": [{ "id": "…", "stated": true }] }
\`\`\``;
}

/** What is wrong with a verdict for `benchCase`: a fact missing, unknown or repeated. */
export function judgeVerdictErrors(benchCase: ReaderCase, verdict: JudgeVerdict): string[] {
  const want = benchCase.gold.facts.map((entry) => entry.id);
  const got = verdict.facts.map((entry) => entry.id);
  const errors: string[] = [];
  for (const id of want) if (!got.includes(id)) errors.push(`The verdict has no entry for fact "${id}".`);
  for (const id of new Set(got)) {
    if (!want.includes(id)) errors.push(`"${id}" is not a fact of this question.`);
    else if (got.filter((other) => other === id).length > 1) errors.push(`Fact "${id}" appears more than once.`);
  }
  return errors;
}

/** The share of gold facts the verdict marks stated. */
export function accuracyOf(benchCase: ReaderCase, verdict: JudgeVerdict): number {
  const stated = new Set(verdict.facts.filter((entry) => entry.stated).map((entry) => entry.id));
  return benchCase.gold.facts.filter((entry) => stated.has(entry.id)).length / benchCase.gold.facts.length;
}

const normalized = (path: string) => path.replace(/\\/g, "/").replace(/^\.\//, "");

/** The share of the case's required files the answer cites, by file. */
export function evidenceRecall(benchCase: ReaderCase, answer: ReaderAnswer): number {
  const cited = new Set(answer.evidence.map((entry) => normalized(entry.path)));
  const required = benchCase.gold.evidence.required;
  return required.filter((path) => cited.has(path)).length / required.length;
}

/** How many entries of each kind: what an answer cites, or what its tools read. */
export type KindCounts = Record<EvidenceKind | "state-chart", number>;

const noCounts = (): KindCounts => ({ source: 0, page: 0, "feature-map": 0, "state-chart": 0, other: 0 });

/** The answer's citations by kind; a cited chart counts as a chart, not as its Page. */
export function citedKinds(answer: ReaderAnswer): KindCounts {
  const counts = noCounts();
  for (const entry of answer.evidence) counts[entry.chartId ? "state-chart" : evidenceKind(entry.path)] += 1;
  return counts;
}

/** The distinct files the tools read, by kind. */
export function readKinds(paths: readonly string[]): KindCounts {
  const counts = noCounts();
  for (const path of new Set(paths.map(normalized))) counts[evidenceKind(path)] += 1;
  return counts;
}

/**
 * A Page's source with every State chart element cut out, its prose kept:
 * `texts` are the elements as the Page writes them (`locatePageStateCharts`).
 * A text the source does not hold is an error, never skipped, so the
 * wiki-alone condition cannot keep a chart by accident.
 */
export function withoutCharts(source: string, texts: readonly string[]): string {
  let out = source;
  for (const text of texts) {
    const at = out.indexOf(text);
    if (at < 0) throw new Error("A State chart's text is not in its Page.");
    out = out.slice(0, at) + out.slice(at + text.length);
  }
  return out;
}

/** One trial, as the report reads it. */
export type ReaderTrial = {
  caseId: string;
  condition: ReaderCondition;
  trial: number;
  /** Null when the reader gave no valid answer. */
  answer: ReaderAnswer | null;
  /** Which Agent gave no valid output, and its error. */
  failure: { at: "reader" | "judge"; error: string } | null;
  accuracy: number | null;
  /** Fact ids the judge marked stated. */
  stated: string[];
  recall: number | null;
  ms: number;
  /** Reader invocations, validation retries included. */
  calls: number;
  rounds: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  /** True when every invocation reported its provider usage. */
  usageMeasured: boolean;
  reads: KindCounts;
  cited: KindCounts;
};

/**
 * A trial as `bench/results/` commits it: scores and counts, and no text an
 * Agent wrote. The answer, its evidence list and any error stay in
 * `bench/transcripts/`, never committed, as the bench's other free text does.
 */
export type ReaderTrialRecord = Omit<ReaderTrial, "answer" | "failure"> & {
  answered: boolean;
  failedAt: "reader" | "judge" | null;
};

export function trialRecord(trial: ReaderTrial): ReaderTrialRecord {
  const { answer, failure, ...rest } = trial;
  return { ...rest, answered: answer !== null, failedAt: failure?.at ?? null };
}

/** A sample's spread: mean, median, p95, min and max. */
export type Spread = { mean: number; p50: number; p95: number; min: number; max: number; n: number };

export function spreadOf(values: readonly number[]): Spread {
  return {
    mean: mean(values),
    p50: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    min: values.length ? Math.min(...values) : NaN,
    max: values.length ? Math.max(...values) : NaN,
    n: values.length,
  };
}

/** One condition over a set of trials. */
export type ConditionSummary = {
  condition: ReaderCondition;
  trials: number;
  failed: number;
  accuracy: Spread;
  recall: Spread;
  seconds: Spread;
  rounds: Spread;
  toolCalls: Spread;
  inputTokens: Spread;
  outputTokens: Spread;
  /** Mean distinct files read per trial, and mean citations per answer, by kind. */
  reads: KindCounts;
  cited: KindCounts;
};

function meanCounts(counts: readonly KindCounts[]): KindCounts {
  const out = noCounts();
  for (const key of Object.keys(out) as (keyof KindCounts)[]) out[key] = mean(counts.map((entry) => entry[key]));
  return out;
}

export function summarize(condition: ReaderCondition, trials: readonly ReaderTrial[]): ConditionSummary {
  const mine = trials.filter((trial) => trial.condition === condition);
  const answered = mine.filter((trial) => trial.answer !== null);
  const scored = <K extends keyof ReaderTrial>(key: K) =>
    answered.map((trial) => trial[key]).filter((value): value is NonNullable<ReaderTrial[K]> & number => typeof value === "number");
  return {
    condition,
    trials: mine.length,
    failed: mine.length - answered.length,
    // A failed trial answered nothing: it scores zero, as a person who got no answer would.
    accuracy: spreadOf([...scored("accuracy"), ...Array(mine.length - answered.length).fill(0)]),
    recall: spreadOf([...scored("recall"), ...Array(mine.length - answered.length).fill(0)]),
    seconds: spreadOf(mine.map((trial) => trial.ms / 1000)),
    rounds: spreadOf(mine.map((trial) => trial.rounds)),
    toolCalls: spreadOf(mine.map((trial) => trial.toolCalls)),
    inputTokens: spreadOf(mine.map((trial) => trial.inputTokens)),
    outputTokens: spreadOf(mine.map((trial) => trial.outputTokens)),
    reads: meanCounts(mine.map((trial) => trial.reads)),
    cited: meanCounts(answered.map((trial) => trial.cited)),
  };
}
