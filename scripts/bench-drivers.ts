/**
 * Driving one CodeWiki workflow against an Agent (COD-205).
 *
 * Shared by the benchmark runner and the gold seeder. They must use one path:
 * if seeding drove the workflow differently from measuring, the gold would
 * describe something other than what is scored, and nothing downstream would
 * ever say so.
 *
 * Everything here drives the product's workflows end to end — Agent
 * invocations, Page generation and refresh, disk writes — which is why it
 * sits in `scripts/` rather than `src/lib/bench/`, which holds the harness's
 * own parts (scoring, fingerprints, traces, and the anchor checkout).
 */

import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { decorateAgent, type Agent, type AgentInvokeOptions, type AgentResult } from "@/lib/agents/agent";
import type { RepositoryToolSetId } from "@/lib/agents/repository-tools";
import { resolveAgent } from "@/lib/agents/resolve";
import type { AgentCall } from "@/lib/agents/metered";
import type { Anchor, DiffAnchor } from "@/lib/bench/anchor";
import { withAnchor, withDiffAnchor } from "@/lib/bench/anchor";
import { diffOutputOf, flowOutputOf, qaOutputOf } from "@/lib/bench/outputs";
import { scoreDiff, scoreFlow, scoreQa } from "@/lib/bench/scorers";
import { TRACES_DIR, TRANSCRIPTS_DIR } from "@/lib/bench/serialize";
import type { TraceEvent, TraceRecorder } from "@/lib/bench/trace";
import { digestText, traceToJsonl } from "@/lib/bench/trace";
import { renderTranscript, runsToPrune } from "@/lib/bench/transcript";
import { terminalReasonOf } from "@/lib/bench/trial";
import type {
  BenchCase,
  BenchWorkflow,
  DiffOutput,
  FlowOutput,
  QaOutput,
  ScorerVerdict,
} from "@/lib/bench/types";
import { checkDriftForPaths } from "@/lib/wiki/freshness/affected";
import type { ImpactPlan, ImpactPolicy } from "@/lib/wiki/freshness/impact";
import { planBetween } from "@/lib/wiki/freshness/impact-io";
import { createSystemGit, type GitPort } from "@/lib/git";
import { splitPage } from "@/lib/wiki/page/frontmatter";
import { runAskTurn, type AskRoutingOptions } from "@/lib/wiki/ask/ask";
import { FROZEN_ASK_CONFIGURATION, isFrozenAskConfiguration } from "@/lib/wiki/ask/ask-routing";
import type { AskEvidenceOptions } from "@/lib/evidence/ask-evidence";
import type { EvidencePack } from "@/lib/evidence/pack";
import { generatePage } from "@/lib/wiki/generation/generate-page";
import type { GenerateExecutionResult } from "@/lib/wiki/generation/generate-page";
import { refreshPages } from "@/lib/wiki/refresh/page-refresh";
import { readPage } from "@/lib/wiki/store/read";
import type { Reference } from "@/lib/wiki/page/schema";

/** One Agent invocation, kept whole — stderr included. */
export type Invocation = { prompt: string; result: AgentResult };

/**
 * What one workflow run produced: the reduced output *and* its verdict.
 *
 * Both, because the two consumers want different halves — the runner scores,
 * the seeder harvests candidates — and computing the verdict here is what keeps
 * the case's narrowed type in scope, so neither caller needs a cast back to it.
 */
type DriveResult =
  | { workflow: "qa"; output: QaOutput | null; verdict: ScorerVerdict | null }
  | { workflow: "flow"; output: FlowOutput; verdict: ScorerVerdict }
  | { workflow: "diff"; output: DiffOutput; verdict: ScorerVerdict };

/** A 1-based invocation sequence for one trial. */
export function invocationCounter(): () => number {
  let invocations = 0;
  return () => (invocations += 1);
}

/**
 * Wrap an Agent so every invocation is captured in full.
 *
 * Deliberately not `meteredAgent`: that seam exists for the product's telemetry
 * sink and hands on `stdout` only. Which stream carries a failure varies by
 * agent and by failure — CodeWiki's own transient-failure matcher reads both
 * (`isTransientAgentFailure`) rather than guessing — so a transcript that keeps only one
 * leaves some runs as an undiagnosable `error` category, which is the state
 * this harness can least afford.
 *
 * With a `trace`, it also frames each invocation in the trial's trace and
 * forwards the adapter's own events into it (COD-209). The prompt enters the
 * trace only as a digest and a length. Two wrappers in one trial (a routed
 * attempt and its fallback, COD-208) share `nextInvocation`, so their
 * invocations number as one sequence.
 */
export function recordingAgent(
  agent: Agent,
  sink: (invocation: Invocation) => void,
  trace?: TraceRecorder,
  nextInvocation: () => number = invocationCounter(),
): Agent {
  return decorateAgent(agent, async (prompt, opts) => {
    if (!trace) {
      const result = await agent.invoke(prompt, opts);
      sink({ prompt, result });
      return result;
    }

    const invocation = nextInvocation();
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
  });
}

/**
 * Why a `--routing` run cannot route, or null when it can. Ask routing
 * replaces only the frozen configuration (ADR-0069): on any other Agent every
 * turn falls back to that Agent, while the treatment would still record a
 * routed policy and a frozen fallback that never ran.
 */
export function routingRefusal(requested: {
  agentId: string;
  model: string | undefined;
  effort: string | undefined;
}): string | null {
  if (isFrozenAskConfiguration(requested)) return null;
  const frozen = FROZEN_ASK_CONFIGURATION;
  return (
    `--routing routes only the frozen configuration ` +
    `(${frozen.agentId} · ${frozen.model} · ${frozen.effort}, or effort unset); ` +
    `on ${requested.agentId} · ${requested.model ?? "—"} · ${requested.effort ?? "—"} every turn would fall back`
  );
}

/**
 * The routed Agent builder a `--routing` trial hands Ask (COD-208). It
 * resolves with the run's own Agent options, tools included, changing only
 * the configuration's model and effort and routing's runtime overrides, and
 * records into the same sink and invocation sequence as the run's Agent, so
 * a trial counts and traces a routed attempt and its fallback as one.
 */
export function routedAgentBuilder(input: {
  capacityKey: string;
  repositoryTools: RepositoryToolSetId;
  record: (invocation: Invocation) => void;
  trace: TraceRecorder;
  nextInvocation: () => number;
  /** Injectable for tests. */
  resolve?: typeof resolveAgent;
}): AskRoutingOptions["createAgent"] {
  const resolve = input.resolve ?? resolveAgent;
  return async (configuration, runtimePolicy) => {
    const routed = await resolve({
      agentId: configuration.agentId,
      ...(configuration.model ? { model: configuration.model } : {}),
      ...(configuration.effort ? { effort: configuration.effort } : {}),
      policy: { capacityKey: input.capacityKey },
      repositoryTools: input.repositoryTools,
      runtimePolicy,
    });
    return routed.ok
      ? recordingAgent(routed.agent, input.record, input.trace, input.nextInvocation)
      : null;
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
 * way out (`canonicalizePageReferences`).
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

/** The References a Page carries on disk now, or none when it is gone. */
async function pageReferences(wikiDir: string, slug: string): Promise<Reference[]> {
  const page = await readPage(slug, wikiDir);
  if (!page) return [];
  return splitPage(page.source)?.frontmatter.references ?? [];
}

/**
 * Diff refresh (COD-212), the way CodeWiki does it: find the Pages citing a
 * changed file, refresh the ones the drift check calls stale or broken, and
 * read the wiki back afterwards.
 *
 * Fresh Pages are not refreshed: their citations still hash the same, so the
 * matcher has already decided they were unaffected, and that decision is part
 * of what the case measures. `unknown` Pages are not refreshed either, since
 * refresh would refuse them; if gold needs one, the miss is the measurement.
 *
 * Under an impact treatment (COD-210) the plan picks the Pages instead, and
 * every Page it lists for review is flagged without a refresh, the same way
 * a `needs-full-repair` refusal is: the run names it to a person.
 */
async function driveDiff(
  agent: Agent,
  anchor: DiffAnchor,
  shaAfter: string,
  options: DriveOptions,
): Promise<DiffOutput> {
  // The anchor's private tracking ref is this run's trunk (see acquireDiffAnchor).
  const git = createSystemGit({ trunkRemote: anchor.trunkRemote });
  return refreshAffected(agent, anchor, shaAfter, options, git);
}

async function refreshAffected(
  agent: Agent,
  anchor: DiffAnchor,
  shaAfter: string,
  options: DriveOptions,
  git: GitPort,
): Promise<DiffOutput> {
  const affected = await checkDriftForPaths(
    { cwd: anchor.root, wikiDir: anchor.wikiDir },
    anchor.changedPaths,
    { git },
  );
  if (!affected.ok) throw new Error(`drift check failed: ${affected.message}`);

  const slugToPageId = new Map(
    affected.pages.flatMap((page) => (page.id ? [[page.slug, page.id] as const] : [])),
  );
  let stale = affected.pages
    .filter((page) => page.state === "stale" || page.state === "broken")
    .map((page) => page.slug);
  let reviewed: string[] = [];
  if (options.impact) {
    const plan = await planBetween(
      { cwd: anchor.root, wikiDir: anchor.wikiDir },
      anchor.shaBefore,
      shaAfter,
      options.impact,
      git,
    );
    options.onImpactPlan?.(plan);
    // A Page only the expansion reached cites no changed file, so the drift
    // check above never saw it: take its id from the plan.
    for (const page of [...plan.selected, ...plan.review]) {
      if (page.id) slugToPageId.set(page.slug, page.id);
    }
    stale = plan.selected.map((page) => page.slug);
    reviewed = plan.review.map((page) => page.slug);
  }

  const refreshed = stale.length
    ? (
        await refreshPages({
          agent,
          cwd: anchor.root,
          wikiDir: anchor.wikiDir,
          slugs: stale,
          // A throwaway wiki in a temporary worktree: nothing here acts for a
          // human, so it runs as the Unattended run it is (ADR-0059).
          authority: "unattended",
          git,
        })
      ).pages
    : [];

  const referencesAfter = (
    await Promise.all(refreshed.map(({ slug }) => pageReferences(anchor.wikiDir, slug)))
  ).flat();
  const output = diffOutputOf(refreshed, referencesAfter, slugToPageId);
  const flagged = new Set(output.flaggedPages);
  for (const slug of reviewed) {
    const id = slugToPageId.get(slug);
    if (id && !flagged.has(id)) output.flaggedPages.push(id);
  }
  return output;
}

/**
 * The prompt modules each workflow's Agent reads, declared beside the driver
 * that runs it: the treatment's `promptTemplateDigest` is their union, so a
 * workflow cannot be measured under wording the digest does not cover.
 */
export const WORKFLOW_PROMPT_SOURCES: Readonly<Record<BenchWorkflow, readonly string[]>> = {
  qa: ["src/lib/wiki/ask/ask.ts", "src/lib/evidence/ask-evidence.ts"],
  flow: ["src/lib/wiki/generation/prompts.ts", "src/lib/wiki/generation/authoring-guide.ts"],
  diff: ["src/lib/wiki/refresh/refresh-prompt.ts", "src/lib/wiki/generation/prompts.ts"],
};

/** What a treatment changes about how a workflow is driven. */
type DriveOptions = {
  /** Pre-select an EvidencePack into the qa prompt (COD-204). */
  evidence?: AskEvidenceOptions;
  onEvidencePack?: (pack: EvidencePack) => void;
  /** Plan a diff case's refresh under this impact policy (COD-210). */
  impact?: Partial<ImpactPolicy>;
  onImpactPlan?: (plan: ImpactPlan) => void;
  /** Route each qa turn under the Ask routing policy (COD-208). */
  routing?: AskRoutingOptions;
};

/** Dispatch one case to its workflow driver. A diff case needs a {@link DiffAnchor}. */
export async function driveCase(
  benchCase: BenchCase,
  agent: Agent,
  anchor: Anchor | DiffAnchor,
  options: DriveOptions = {},
): Promise<DriveResult> {
  if (benchCase.workflow === "qa") {
    const result = await runAskTurn({
      agent,
      cwd: anchor.root,
      wikiDir: anchor.wikiDir,
      question: benchCase.question,
      ...(options.evidence
        ? { evidence: { ...options.evidence, onPack: options.onEvidencePack } }
        : {}),
      ...(options.routing ? { routing: options.routing } : {}),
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

  if (!("changedPaths" in anchor)) {
    throw new Error(`diff case "${benchCase.id}" needs a diff anchor`);
  }
  const output = await driveDiff(agent, anchor, benchCase.shaAfter, options);
  return { workflow: "diff", output, verdict: scoreDiff(benchCase, output) };
}

/** Check out the right anchor for a case, run `fn`, and release it. */
export function withCaseAnchor<T>(
  repoRoot: string,
  benchCase: BenchCase,
  manifestAnchor: string,
  fn: (anchor: Anchor | DiffAnchor) => Promise<T>,
): Promise<T> {
  return benchCase.workflow === "diff"
    ? withDiffAnchor(repoRoot, benchCase.shaBefore, benchCase.shaAfter, fn)
    : withAnchor(repoRoot, manifestAnchor, fn);
}
