/**
 * Driving one CodeWiki workflow against an Agent (COD-205).
 *
 * Shared by the benchmark runner and the gold seeder. They must use one path:
 * if seeding drove the workflow differently from measuring, the gold would
 * describe something other than what is scored, and nothing downstream would
 * ever say so.
 *
 * Everything here does IO — Agent invocations, worktrees, disk reads — which is
 * why it sits in `scripts/` rather than `src/lib/bench/`, where the pure and
 * testable half lives.
 */

import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";

import type { Agent, AgentInvokeOptions, AgentResult } from "@/lib/agents/agent";
import { AGENTS } from "@/lib/agents/catalog";
import { getDeepSeekCredential } from "@/lib/agents/credentials";
import type { AgentCall } from "@/lib/agents/metered";
import type { Anchor } from "@/lib/bench/anchor";
import { flowOutputOf, qaOutputOf } from "@/lib/bench/outputs";
import { scoreFlow, scoreQa } from "@/lib/bench/scorers";
import { TRACES_DIR, TRANSCRIPTS_DIR } from "@/lib/bench/serialize";
import type { TraceEvent, TraceRecorder } from "@/lib/bench/trace";
import { digestText, traceToJsonl } from "@/lib/bench/trace";
import { renderTranscript, runsToPrune } from "@/lib/bench/transcript";
import { terminalReasonOf } from "@/lib/bench/trial";
import type {
  BenchCase,
  FlowOutput,
  QaOutput,
  ScorerVerdict,
} from "@/lib/bench/types";
import { splitPage } from "@/lib/drift/frontmatter";
import { runAskTurn } from "@/lib/wiki/ask";
import { generatePage } from "@/lib/wiki/generate-page";
import type { GenerateExecutionResult } from "@/lib/wiki/generate-page";
import { readPage } from "@/lib/wiki/read";
import type { Reference } from "@/lib/wiki/schema";

/** One Agent invocation, kept whole — stderr included. */
export type Invocation = { prompt: string; result: AgentResult };

/**
 * What one workflow run produced: the reduced output *and* its verdict.
 *
 * Both, because the two consumers want different halves — the runner scores,
 * the seeder harvests candidates — and computing the verdict here is what keeps
 * the case's narrowed type in scope, so neither caller needs a cast back to it.
 */
export type DriveResult =
  | { workflow: "qa"; output: QaOutput | null; verdict: ScorerVerdict | null }
  | { workflow: "flow"; output: FlowOutput; verdict: ScorerVerdict };

/**
 * Wrap an Agent so every invocation is captured in full.
 *
 * Deliberately not `meteredAgent`: that seam exists for the product's telemetry
 * sink and hands on `stdout` only. Which stream carries a failure varies by
 * agent and by failure — CodeWiki's own transient-failure matcher reads both
 * (`failure.ts:96`) rather than guessing — so a transcript that keeps only one
 * leaves some runs as an undiagnosable `error` category, which is the state
 * this harness can least afford.
 *
 * With a `trace`, it also frames each invocation in the trial's trace and
 * forwards the adapter's own events into it (COD-209). The prompt enters the
 * trace only as a digest and a length.
 */
export function recordingAgent(
  agent: Agent,
  sink: (invocation: Invocation) => void,
  trace?: TraceRecorder,
): Agent {
  let invocations = 0;
  return {
    id: agent.id,
    version: agent.version,
    model: agent.model,
    effort: agent.effort,
    toolChannel: agent.toolChannel,
    async invoke(prompt, opts) {
      if (!trace) {
        const result = await agent.invoke(prompt, opts);
        sink({ prompt, result });
        return result;
      }

      invocations += 1;
      const invocation = invocations;
      trace.record({
        kind: "invocation-start",
        invocation,
        promptDigest: digestText(prompt),
        promptChars: prompt.length,
        ...(opts?.attribution ? { stage: opts.attribution.stage } : {}),
      });
      const forward = opts?.onTraceEvent;
      const traced: AgentInvokeOptions = {
        ...opts,
        onTraceEvent: (event) => {
          trace.record({ ...event, invocation });
          forward?.(event);
        },
      };
      const startedAt = Date.now();
      let result: AgentResult;
      try {
        result = await agent.invoke(prompt, traced);
      } catch (err) {
        trace.record({
          kind: "invocation-end",
          invocation,
          transport: "unknown",
          terminalReason: "error",
          durationMs: Date.now() - startedAt,
        });
        throw err;
      }
      const telemetry = result.invocation;
      trace.record({
        kind: "invocation-end",
        invocation,
        transport: telemetry?.transport ?? "unknown",
        terminalReason: terminalReasonOf(result),
        durationMs: Date.now() - startedAt,
        ...(telemetry?.apiRounds === undefined ? {} : { apiRounds: telemetry.apiRounds }),
        ...(telemetry?.retries === undefined ? {} : { retries: telemetry.retries }),
        ...(result.usage ? { usage: result.usage } : {}),
      });
      sink({ prompt, result });
      return result;
    },
  };
}

/** The observation half of an invocation, in the shape `observeCalls` folds. */
export function toCall(invocation: Invocation): AgentCall {
  const { result } = invocation;
  return {
    prompt: invocation.prompt,
    output: result.stdout,
    code: result.code,
    // The trial reports its own wall clock, which includes the work around the
    // calls; a per-call duration would be double-counted and is not used.
    durationMs: 0,
    ...(result.usage ? { usage: result.usage } : {}),
    ...(result.invocation ? { invocation: result.invocation } : {}),
  };
}

/**
 * Every credential value a transcript could echo: the API catalog's
 * environment variables and the key stored through Model Setup.
 */
export async function knownSecrets(): Promise<string[]> {
  const secrets = AGENTS.flatMap((entry) => {
    const value = entry.api ? process.env[entry.api.credentialEnv] : undefined;
    return value ? [value] : [];
  });
  try {
    const stored = await getDeepSeekCredential();
    if (stored?.apiKey) secrets.push(stored.apiKey);
  } catch {
    // An unreadable store holds nothing this run could have used.
  }
  return secrets;
}

/**
 * Write one run's full exchange to the gitignored transcript tree, redacted.
 *
 * This is the only artifact that may hold prompts, answers, and provider prose,
 * and it is kept out of `bench/results/` precisely so that boundary is a
 * directory rather than a per-field judgement nobody re-checks.
 *
 * Best-effort: a transcript that cannot be written must never fail the run it
 * was meant to explain.
 */
export async function writeTranscript(
  repoRoot: string,
  runId: string,
  label: string,
  invocations: readonly Invocation[],
  secrets: readonly string[],
): Promise<void> {
  try {
    const dir = join(repoRoot, TRANSCRIPTS_DIR, runId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${label}.txt`), renderTranscript(invocations, secrets), "utf8");
  } catch {
    // Diagnostics are not worth failing a measured run over.
  }
}

/** Write one trial's trace. Best-effort, like the transcript. */
export async function writeTrace(
  repoRoot: string,
  runId: string,
  label: string,
  events: readonly TraceEvent[],
): Promise<void> {
  try {
    const dir = join(repoRoot, TRACES_DIR, runId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${label}.jsonl`), traceToJsonl(events), "utf8");
  } catch {
    // Same as above: the trace explains a result, it is not one.
  }
}

/**
 * Keep only the newest `keep` run directories under one artifact tree.
 * Best-effort: an artifact that cannot be pruned costs disk, not a run.
 */
export async function pruneRuns(repoRoot: string, tree: string, keep: number): Promise<void> {
  try {
    const root = join(repoRoot, tree);
    const entries = await readdir(root, { withFileTypes: true });
    const runs = await Promise.all(
      entries
        .filter((entry) => entry.isDirectory())
        .map(async (entry) => ({
          name: entry.name,
          mtimeMs: (await stat(join(root, entry.name))).mtimeMs,
        })),
    );
    for (const name of runsToPrune(runs, keep)) {
      await rm(join(root, name), { recursive: true, force: true });
    }
  } catch {
    // Nothing to prune, or nothing prunable.
  }
}

/**
 * The References of the Page a generation published, or none when nothing was.
 *
 * Read back from disk rather than taken from the result: what the Page *says*
 * it cites is what a reader gets, and CodeWiki canonicalizes citations on the
 * way out (`generate-page.ts:503`).
 */
async function publishedReferences(
  wikiDir: string,
  result: GenerateExecutionResult,
): Promise<Reference[]> {
  if (!result.ok || !("slug" in result)) return [];
  const page = await readPage(result.slug, wikiDir);
  if (!page) return [];
  return splitPage(page.source)?.frontmatter.references ?? [];
}

/** Dispatch one case to its workflow driver. */
export async function driveCase(
  benchCase: BenchCase,
  agent: Agent,
  anchor: Anchor,
): Promise<DriveResult> {
  if (benchCase.workflow === "qa") {
    const result = await runAskTurn({
      agent,
      cwd: anchor.root,
      wikiDir: anchor.wikiDir,
      question: benchCase.question,
    });
    const output = qaOutputOf(result);
    return {
      workflow: "qa",
      output,
      verdict: output ? scoreQa(benchCase, output) : null,
    };
  }

  if (benchCase.workflow === "flow") {
    const result = await generatePage({
      agent,
      topic: benchCase.topic,
      cwd: anchor.root,
      wikiDir: anchor.wikiDir,
      // A bench run creates Pages in a throwaway wiki and must persist no
      // policy there, so it acts as the Unattended run it is (ADR-0059).
      authority: "unattended",
    });
    const output = flowOutputOf(result, await publishedReferences(anchor.wikiDir, result));
    return { workflow: "flow", output, verdict: scoreFlow(benchCase, output) };
  }

  throw new Error(`no driver for workflow "${benchCase.workflow}"`);
}
