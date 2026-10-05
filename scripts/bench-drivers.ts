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

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Agent, AgentResult } from "@/lib/agents/agent";
import type { AgentCall } from "@/lib/agents/metered";
import type { Anchor } from "@/lib/bench/anchor";
import { flowOutputOf, qaOutputOf } from "@/lib/bench/outputs";
import { scoreFlow, scoreQa } from "@/lib/bench/scorers";
import { TRANSCRIPTS_DIR } from "@/lib/bench/serialize";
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
 */
export function recordingAgent(
  agent: Agent,
  sink: (invocation: Invocation) => void,
): Agent {
  return {
    id: agent.id,
    version: agent.version,
    model: agent.model,
    effort: agent.effort,
    toolChannel: agent.toolChannel,
    async invoke(prompt, opts) {
      const result = await agent.invoke(prompt, opts);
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
 * Write one run's full exchange to the gitignored transcript tree.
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
): Promise<void> {
  try {
    const dir = join(repoRoot, TRANSCRIPTS_DIR, runId);
    await mkdir(dir, { recursive: true });
    const body = invocations.flatMap((inv, i) => [
      `=== invocation ${i + 1} · exit ${inv.result.code} ===`,
      "--- prompt ---",
      inv.prompt,
      "--- stdout ---",
      inv.result.stdout,
      "--- stderr ---",
      inv.result.stderr,
      "",
    ]);
    await writeFile(join(dir, `${label}.txt`), body.join("\n"), "utf8");
  } catch {
    // Diagnostics are not worth failing a measured run over.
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
