/**
 * The Agent reader study (COD-265): the Feature map against the wiki alone.
 *
 *   pnpm bench:reader                       every case, 3 trials per condition
 *   pnpm bench:reader --case ID             one case (repeatable)
 *   pnpm bench:reader --trials N            trials per case and condition
 *   pnpm bench:reader --blessed             write to bench/results/, to commit
 *
 * Both conditions run from their own worktree at the anchor of
 * bench/reader-cases.yaml, with one Agent configuration: `map` as the anchor
 * holds it, `wiki` with the Feature map file removed and every State chart
 * cut out of its Page, committed so the Agent's file universe does not list
 * them. A judge Agent marks each answer's gold facts stated or not; it reads
 * no file. Output goes to bench/local/reader-<stamp>/, or bench/results/ with
 * --blessed: trials.jsonl, summary.json and report.md, none of which holds text
 * an Agent wrote. Each answer, its evidence list and any error go to
 * bench/transcripts/<runId>/answers.jsonl, which is never committed.
 */

import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

import { decorateAgent, type Agent, type AgentResult, type AgentTraceEvent } from "@/lib/agents/agent";
import { generateValidatedJson } from "@/lib/agents/agent-json";
import { resolveAgent } from "@/lib/agents/resolve";
import { acquireAnchor, commitAnchorChange, type Anchor } from "@/lib/bench/anchor";
import {
  accuracyOf,
  citedKinds,
  CONDITION_WORDS,
  evidenceRecall,
  judgePrompt,
  JudgeVerdictSchema,
  judgeVerdictErrors,
  READER_CONDITIONS,
  ReaderAnswerSchema,
  ReaderCasesSchema,
  readerPrompt,
  readKinds,
  summarize,
  trialRecord,
  withoutCharts,
  type ConditionSummary,
  type JudgeVerdict,
  type ReaderCase,
  type ReaderCondition,
  type ReaderTrial,
  type Spread,
} from "@/lib/bench/reader-eval";
import { samePath } from "@/lib/util/path";
import { locatePageStateCharts } from "@/lib/wiki/page/compile-core";
import { loadPageDocs } from "@/lib/wiki/store/wiki-pages";

const CASES_FILE = join("bench", "reader-cases.yaml");

type Args = {
  cases: string[];
  trials: number;
  agentId: string;
  model: string | null;
  effort: string | null;
  judgeId: string;
  judgeModel: string | null;
  concurrency: number;
  blessed: boolean;
};

function parseArgs(argv: string[]): Args {
  const args: Args = {
    cases: [],
    trials: 3,
    agentId: "deepseek",
    model: "deepseek-v4-flash",
    effort: "high",
    judgeId: "claude",
    judgeModel: "sonnet",
    concurrency: 3,
    blessed: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${argv[i - 1]} needs a value`);
      return next;
    };
    switch (argv[i]) {
      case "--case":
        args.cases.push(value());
        break;
      case "--trials":
        args.trials = Number(value());
        break;
      case "--agent":
        args.agentId = value();
        args.model = null;
        args.effort = null;
        break;
      case "--model":
        args.model = value();
        break;
      case "--effort":
        args.effort = value();
        break;
      case "--judge":
        args.judgeId = value();
        args.judgeModel = null;
        break;
      case "--judge-model":
        args.judgeModel = value();
        break;
      case "--concurrency":
        args.concurrency = Number(value());
        break;
      case "--blessed":
        args.blessed = true;
        break;
      default:
        throw new Error(`unknown argument ${argv[i]}`);
    }
  }
  if (!Number.isInteger(args.trials) || args.trials < 1) throw new Error("--trials must be a positive integer");
  if (!Number.isInteger(args.concurrency) || args.concurrency < 1) throw new Error("--concurrency must be a positive integer");
  return args;
}

/**
 * The wiki-alone condition: the Feature map file gone and every State chart
 * cut out of its Page, committed. Returns how many charts were cut.
 */
async function hideFeatureMap(anchor: Anchor): Promise<number> {
  await rm(join(anchor.wikiDir, "feature-map.json"), { force: true });
  await rm(join(anchor.wikiDir, "page-successors.json"), { force: true });
  let cut = 0;
  for (const doc of await loadPageDocs(anchor.wikiDir)) {
    if (!doc.source?.includes("StateChart")) continue;
    const located = await locatePageStateCharts(doc.source);
    if (!located.ok) throw new Error(`${doc.slug}: its State charts cannot be located. ${located.errors.join(" ")}`);
    if (located.charts.length === 0) continue;
    await writeFile(doc.path, withoutCharts(doc.source, located.charts.map((chart) => chart.text)), "utf8");
    cut += located.charts.length;
  }
  await commitAnchorChange(anchor, "bench: the wiki alone, with no Feature map and no State chart");
  return cut;
}

/** What one reader trial's invocations spent and read. */
type Observed = {
  calls: number;
  rounds: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  usageMeasured: boolean;
  reads: string[];
};

function observing(agent: Agent, observed: Observed): Agent {
  return decorateAgent(agent, async (prompt, opts) => {
    const forward = opts.onTraceEvent;
    const result: AgentResult = await agent.invoke(prompt, {
      ...opts,
      onTraceEvent: (event: AgentTraceEvent) => {
        if (event.kind === "round") observed.rounds += 1;
        if (event.kind === "tool") {
          observed.toolCalls += 1;
          for (const read of event.observation.read ?? []) observed.reads.push(read.path);
        }
        forward?.(event);
      },
    });
    observed.calls += 1;
    if (result.usage) {
      observed.inputTokens += result.usage.inputTokens;
      observed.outputTokens += result.usage.outputTokens;
      observed.cachedInputTokens += result.usage.cachedInputTokens ?? 0;
    } else {
      observed.usageMeasured = false;
    }
    return result;
  });
}

async function runTrial(
  benchCase: ReaderCase,
  condition: ReaderCondition,
  trial: number,
  anchor: Anchor,
  reader: Agent,
  judge: Agent,
  judgeDir: string,
): Promise<ReaderTrial> {
  const observed: Observed = {
    calls: 0,
    rounds: 0,
    toolCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    usageMeasured: true,
    reads: [],
  };
  const started = Date.now();
  const outcome = await generateValidatedJson({
    agent: observing(reader, observed),
    label: "Reader study",
    cwd: anchor.root,
    repositoryAccess: { mode: "full" },
    attribution: { stage: "other", unit: "bench-reader" },
    maxAttempts: 2,
    buildPrompt: (errors) => readerPrompt(benchCase.question, errors),
    requiredKey: "answer",
    schema: ReaderAnswerSchema,
    transform: (answer) => ({ value: answer }),
  }).catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
  const ms = Date.now() - started;

  const base = {
    caseId: benchCase.id,
    condition,
    trial,
    ms,
    calls: observed.calls,
    rounds: observed.rounds,
    toolCalls: observed.toolCalls,
    inputTokens: observed.inputTokens,
    outputTokens: observed.outputTokens,
    cachedInputTokens: observed.cachedInputTokens,
    usageMeasured: observed.usageMeasured && observed.calls > 0,
    reads: readKinds(observed.reads),
  };
  if (!outcome.ok) {
    return { ...base, answer: null, failure: { at: "reader", error: outcome.error }, accuracy: null, stated: [], recall: null, cited: citedKinds({ answer: "-", evidence: [] }) };
  }

  const answer = outcome.value;
  const verdict = await generateValidatedJson<JudgeVerdict, JudgeVerdict>({
    agent: judge,
    label: "Reader study judge",
    cwd: judgeDir,
    repositoryAccess: { mode: "none" },
    attribution: { stage: "other", unit: "bench-reader-judge" },
    maxAttempts: 2,
    buildPrompt: (errors) => judgePrompt(benchCase, answer.answer, errors),
    requiredKey: "facts",
    schema: JudgeVerdictSchema,
    transform: (value) => {
      const errors = judgeVerdictErrors(benchCase, value);
      return errors.length > 0 ? { errors } : { value };
    },
  });
  return {
    ...base,
    answer,
    failure: verdict.ok ? null : { at: "judge", error: verdict.error },
    accuracy: verdict.ok ? accuracyOf(benchCase, verdict.value) : null,
    stated: verdict.ok ? verdict.value.facts.filter((entry) => entry.stated).map((entry) => entry.id) : [],
    recall: evidenceRecall(benchCase, answer),
    cited: citedKinds(answer),
  };
}

/** Run `jobs` with at most `limit` at once, in order of start. */
async function pool<T>(jobs: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: T[] = new Array(jobs.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, jobs.length) }, async () => {
      while (next < jobs.length) {
        const index = next++;
        results[index] = await jobs[index]!();
      }
    }),
  );
  return results;
}

const fmt = (value: number, digits = 2) => (Number.isFinite(value) ? value.toFixed(digits) : "–");
const spread = (s: Spread, digits = 2) => `${fmt(s.mean, digits)} (p50 ${fmt(s.p50, digits)}, ${fmt(s.min, digits)}–${fmt(s.max, digits)})`;
const whole = (s: Spread) => `${fmt(s.mean, 0)} (p50 ${fmt(s.p50, 0)}, ${fmt(s.min, 0)}–${fmt(s.max, 0)})`;

function report(input: {
  runId: string;
  cases: readonly ReaderCase[];
  anchor: string;
  args: Args;
  reader: Agent;
  judge: Agent;
  chartsCut: number;
  trials: readonly ReaderTrial[];
  summaries: Record<ReaderCondition, ConditionSummary>;
  byCase: { caseId: string; chart: boolean; wiki: ConditionSummary; map: ConditionSummary }[];
}): string {
  const { summaries, byCase } = input;
  const lines = [
    `# Agent reader study \`${input.runId}\``,
    "",
    "**An Agent reader is not a person.** These numbers say how a model finds and states behaviour from the files; how a person reads the Feature map is COD-266, the person comparison.",
    "",
    "## Setup",
    "",
    `- anchor: \`${input.anchor}\``,
    `- reader: \`${input.reader.id}\` · model \`${input.reader.model ?? "default"}\` · effort \`${input.reader.effort ?? "default"}\``,
    `- judge: \`${input.judge.id}\` · model \`${input.judge.model ?? "default"}\`, reading no file`,
    `- ${input.cases.length} questions × ${input.args.trials} trials × 2 conditions`,
    `- \`wiki\`: ${CONDITION_WORDS.wiki} (${input.chartsCut} charts cut)`,
    `- \`map\`: ${CONDITION_WORDS.map}`,
    "",
    "## Per condition",
    "",
    "Each cell is the mean, then the median and the range over trials. A trial with no valid answer scores 0 accuracy and 0 recall.",
    "",
    "measure | wiki | map",
    "--- | --- | ---",
    `accuracy (share of gold facts stated) | ${spread(summaries.wiki.accuracy)} | ${spread(summaries.map.accuracy)}`,
    `evidence recall (gold files cited) | ${spread(summaries.wiki.recall)} | ${spread(summaries.map.recall)}`,
    `seconds | ${whole(summaries.wiki.seconds)} | ${whole(summaries.map.seconds)}`,
    `provider rounds | ${whole(summaries.wiki.rounds)} | ${whole(summaries.map.rounds)}`,
    `tool calls | ${whole(summaries.wiki.toolCalls)} | ${whole(summaries.map.toolCalls)}`,
    `input tokens | ${whole(summaries.wiki.inputTokens)} | ${whole(summaries.map.inputTokens)}`,
    `output tokens | ${whole(summaries.wiki.outputTokens)} | ${whole(summaries.map.outputTokens)}`,
    `failed trials | ${summaries.wiki.failed} of ${summaries.wiki.trials} | ${summaries.map.failed} of ${summaries.map.trials}`,
    "",
    "## Where the evidence was found",
    "",
    "Mean per trial: distinct files the tools read, and entries the answer cited, by kind.",
    "",
    "kind | wiki: read | wiki: cited | map: read | map: cited",
    "--- | --- | --- | --- | ---",
    ...(["source", "page", "feature-map", "state-chart", "other"] as const).map(
      (kind) =>
        `${kind} | ${fmt(summaries.wiki.reads[kind], 1)} | ${fmt(summaries.wiki.cited[kind], 1)} | ${fmt(summaries.map.reads[kind], 1)} | ${fmt(summaries.map.cited[kind], 1)}`,
    ),
    "",
    "## Per question",
    "",
    "question | chart | accuracy wiki → map | recall wiki → map | seconds wiki → map | input tokens wiki → map",
    "--- | --- | --- | --- | --- | ---",
    ...byCase.map(
      ({ caseId, chart, wiki, map }) =>
        `${caseId} | ${chart ? "yes" : "no"} | ${fmt(wiki.accuracy.mean)} → ${fmt(map.accuracy.mean)} | ${fmt(wiki.recall.mean)} → ${fmt(map.recall.mean)} | ${fmt(wiki.seconds.mean, 0)} → ${fmt(map.seconds.mean, 0)} | ${fmt(wiki.inputTokens.mean, 0)} → ${fmt(map.inputTokens.mean, 0)}`,
    ),
    "",
    "## Facts stated, per question",
    "",
    ...input.cases.flatMap((benchCase) => [
      `### ${benchCase.id}`,
      "",
      "fact | wiki | map",
      "--- | --- | ---",
      ...benchCase.gold.facts.map((entry) => {
        const count = (condition: ReaderCondition) =>
          input.trials.filter((trial) => trial.caseId === benchCase.id && trial.condition === condition && trial.stated.includes(entry.id)).length;
        return `${entry.id} | ${count("wiki")}/${input.args.trials} | ${count("map")}/${input.args.trials}`;
      }),
      "",
    ]),
    "## Failures",
    "",
    ...(input.trials.some((trial) => trial.failure)
      ? [
          ...input.trials
            .filter((trial) => trial.failure)
            .map(
              (trial) =>
                `- ${trial.caseId} · ${trial.condition} · trial ${trial.trial}: ${trial.failure?.at === "judge" ? "the judge gave no valid verdict" : "the reader gave no valid answer"}`,
            ),
          "",
          `The errors are in \`bench/transcripts/${input.runId}/answers.jsonl\`, which is not committed.`,
        ]
      : ["None."]),
    "",
  ];
  return lines.join("\n");
}

export async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const repoRoot = process.cwd();
  const file = ReaderCasesSchema.parse(parseYaml(await readFile(join(repoRoot, CASES_FILE), "utf8")));
  const unknown = args.cases.filter((id) => !file.cases.some((entry) => entry.id === id));
  if (unknown.length > 0) {
    console.error(`error: no case with id ${unknown.map((id) => `"${id}"`).join(", ")}`);
    return 2;
  }
  const cases = args.cases.length > 0 ? file.cases.filter((entry) => args.cases.includes(entry.id)) : file.cases;

  // Both Agents before any worktree: a missing credential fails in a second.
  const agentOf = async (agentId: string, model: string | null, effort: string | null) => {
    const resolved = await resolveAgent({ agentId, model: model ?? undefined, effort: effort ?? undefined, policy: { capacityKey: repoRoot } });
    if (!resolved.ok) throw new Error(`cannot resolve Agent "${agentId}": ${resolved.message}`);
    return resolved.agent;
  };
  const reader = await agentOf(args.agentId, args.model, args.effort);
  const judge = await agentOf(args.judgeId, args.judgeModel, null);

  const runId = `reader-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 13)}-${randomBytes(2).toString("hex")}`;
  const outDir = join(repoRoot, "bench", args.blessed ? "results" : "local", runId);
  const transcriptDir = join(repoRoot, "bench", "transcripts", runId);
  await mkdir(outDir, { recursive: true });
  await mkdir(transcriptDir, { recursive: true });
  const judgeDir = await mkdtemp(join(tmpdir(), "codewiki-reader-judge-"));
  const anchors: Partial<Record<ReaderCondition, Anchor>> = {};
  try {
    anchors.map = await acquireAnchor(repoRoot, file.anchor);
    anchors.wiki = await acquireAnchor(repoRoot, file.anchor);
    const chartsCut = await hideFeatureMap(anchors.wiki);
    console.log(`anchor ${file.anchor}: wiki condition cut ${chartsCut} State charts; ${runId}`);

    // Interleaved, so a slow provider period does not fall on one condition.
    const jobs = cases.flatMap((benchCase) =>
      Array.from({ length: args.trials }, (_, index) =>
        READER_CONDITIONS.map((condition) => async () => {
          const trial = await runTrial(benchCase, condition, index + 1, anchors[condition]!, reader, judge, judgeDir);
          console.log(
            `${benchCase.id} · ${condition} · ${trial.trial}: accuracy ${fmt(trial.accuracy ?? NaN)} recall ${fmt(trial.recall ?? NaN)} ${Math.round(trial.ms / 1000)} s${trial.failure ? ` · ${trial.failure.at}: ${trial.failure.error}` : ""}`,
          );
          await writeFile(join(outDir, "trials.jsonl"), JSON.stringify(trialRecord(trial)) + "\n", { flag: "a" });
          const { answer, failure } = trial;
          const entry = { caseId: benchCase.id, condition, trial: trial.trial, answer, failure };
          await writeFile(join(transcriptDir, "answers.jsonl"), JSON.stringify(entry) + "\n", { flag: "a" });
          return trial;
        }),
      ).flat(),
    );
    const trials = await pool(jobs, args.concurrency);

    const summaries = { wiki: summarize("wiki", trials), map: summarize("map", trials) };
    const byCase = cases.map((benchCase) => {
      const mine = trials.filter((trial) => trial.caseId === benchCase.id);
      return { caseId: benchCase.id, chart: benchCase.chart !== undefined, wiki: summarize("wiki", mine), map: summarize("map", mine) };
    });
    await writeFile(
      join(outDir, "summary.json"),
      JSON.stringify(
        {
          runId,
          anchor: file.anchor,
          reader: { id: reader.id, model: reader.model, effort: reader.effort },
          judge: { id: judge.id, model: judge.model },
          trialsPerCondition: args.trials,
          chartsCut,
          summaries,
          byCase,
        },
        null,
        1,
      ) + "\n",
    );
    const text = report({ runId, cases, anchor: file.anchor, args, reader, judge, chartsCut, trials, summaries, byCase });
    await writeFile(join(outDir, "report.md"), text);
    console.log(`\n${text}\nwritten to ${outDir}`);
    return 0;
  } finally {
    await anchors.map?.release();
    await anchors.wiki?.release();
    await rm(judgeDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && samePath(resolve(process.argv[1]), fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    },
  );
}
