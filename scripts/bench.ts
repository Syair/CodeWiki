/**
 * The benchmark runner CLI (COD-205).
 *
 * Everything that costs money or touches the network lives here rather than in
 * `src/lib/bench/`, so the scoring, aggregation, and fingerprint logic stays
 * pure and testable and a real Agent invocation can never be reached from
 * `pnpm test`.
 *
 *   pnpm bench --set smoke
 *   pnpm bench --set blessed --trials 5 --agent deepseek --effort high
 *
 * The runner refuses to invent a baseline. A missing credential is a
 * configuration error with a fix in it, never a fabricated result.
 */

import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";

import type { Agent } from "@/lib/agents/agent";
import { AGENTS } from "@/lib/agents/catalog";
import { resolveAgent } from "@/lib/agents/resolve";
import type { RepositoryToolSetId } from "@/lib/agents/repository-tools";
import { runtimePolicyOf } from "@/lib/agents/runtime/native-agent";
import {
  DEFAULT_RUNTIME_POLICY,
  type NativeRuntimePolicy,
} from "@/lib/agents/runtime/policy";
import {
  MAX_INVOCATION_TOOL_CHARS,
  MAX_TOOL_RESULT_CHARS,
} from "@/lib/agents/repository-tools";
import { systemGit } from "@/lib/git";
import type { AskEvidenceOptions } from "@/lib/evidence/ask-evidence";
import {
  EVIDENCE_PACK_VERSION,
  evidencePackSummary,
  resolveEvidenceConfig,
} from "@/lib/evidence/pack";
import {
  DEFAULT_RETRIEVAL_STRATEGY,
  RETRIEVAL_STRATEGIES,
  STRATEGY_IDENTITY,
  isRetrievalStrategy,
  type RetrievalStrategy,
} from "@/lib/evidence/retrieval";
import { DEFAULT_WIKI_CANDIDATE_CAP } from "@/lib/evidence/wiki-candidates";
import { ROUTED_EVIDENCE, ROUTED_RUNTIME_POLICY, type AskRoutingOptions } from "@/lib/wiki/ask";
import {
  ASK_ROUTING_VERSION,
  DEFAULT_ASK_ROUTING_POLICY,
  FROZEN_ASK_CONFIGURATION,
  ROUTED_ASK_CONFIGURATION,
} from "@/lib/wiki/ask-routing";
import {
  IMPACT_POLICY_VERSION,
  impactTraceSummary,
  resolveImpactPolicy,
  type ImpactPolicy,
} from "@/lib/drift/impact";

import { withAnchor } from "@/lib/bench/anchor";
import { aggregateRun } from "@/lib/bench/aggregate";
import {
  digestManifest,
  digestPromptTemplates,
  repositoryToolsTreatment,
} from "@/lib/bench/fingerprint";
import type { GoldGap } from "@/lib/bench/manifest";
import {
  ManifestError,
  casesByAnchor,
  describeGoldGaps,
  loadManifest,
  precheckGold,
  selectCases,
} from "@/lib/bench/manifest";
import {
  TRACES_DIR,
  TRANSCRIPTS_DIR,
  newRunId,
  writeRunArtifacts,
} from "@/lib/bench/serialize";
import {
  TRACE_SCHEMA_VERSION,
  createTraceRecorder,
  goldFilesOf,
  traceToolRetrieval,
} from "@/lib/bench/trace";
import { DEFAULT_RETAINED_RUNS } from "@/lib/bench/transcript";
import { allKnownSecrets } from "@/lib/credentials/store";
import { buildTrial } from "@/lib/bench/trial";

import type { Invocation } from "./bench-drivers";
import {
  driveCase,
  invocationCounter,
  pruneRuns,
  recordingAgent,
  routedAgentBuilder,
  routingRefusal,
  toCall,
  withCaseAnchor,
  writeTrace,
  writeTranscript,
} from "./bench-drivers";
import type {
  BenchCase,
  BenchCaseSet,
  BenchFailureCategory,
  BenchFingerprint,
  BenchTrial,
  BenchWorkflow,
  ScorerVerdict,
} from "@/lib/bench/types";

/** Prompt templates whose wording silently redefines what a baseline measured. */
const PROMPT_TEMPLATE_SOURCES = [
  "src/lib/wiki/prompts.ts",
  "src/lib/wiki/authoring-guide.ts",
  "src/lib/wiki/refresh-prompt.ts",
];

const DEFAULT_MANIFEST = join("bench", "manifest.yaml");

/** The frozen baseline treatment (COD-205). Overridable for reference configs. */
const {
  agentId: DEFAULT_AGENT,
  model: DEFAULT_MODEL,
  effort: DEFAULT_EFFORT,
} = FROZEN_ASK_CONFIGURATION;

/** How to make `agentId` resolvable, from its catalog entry. */
function credentialHint(agentId: string): string {
  const entry = AGENTS.find((candidate) => candidate.id === agentId);
  if (entry?.api) {
    return `Set ${entry.api.credentialEnv}, or configure the credential in Model Setup, then re-run.`;
  }
  return entry?.binary
    ? `Install ${entry.binary} on PATH, then re-run.`
    : "Pick an Agent from the catalog, then re-run.";
}
const DEFAULT_TRIALS = 5;

type Args = {
  set: BenchCaseSet;
  trials: number;
  agentId: string;
  model: string | undefined;
  effort: string | undefined;
  manifest: string;
  /** Keep each trial's full, redacted exchange (COD-209). Off by default. */
  transcripts: boolean;
  /** Run only these case ids, from any set. Such a run is never a baseline. */
  cases: string[];
  /** The repository tools a native Agent declares (COD-211). */
  tools: RepositoryToolSetId;
  /** The qa EvidencePack budget in tokens, or null for none (COD-204). */
  evidenceBudget: number | null;
  /** The EvidencePack's retrieval strategy (COD-207); null for the default. */
  retrieval: RetrievalStrategy | null;
  /** The impact preset a diff case plans its refresh under (COD-210); null for the drift check alone. */
  impact: ImpactPreset | null;
  /** Route qa turns under the Ask routing policy (COD-208). Off reproduces the pre-routing run. */
  routing: boolean;
};

class UsageError extends Error {}

/**
 * The impact policies a diff treatment can name (COD-210): the production
 * default and the policies the replay study compared it with
 * (`scripts/bench-impact.ts`).
 */
const IMPACT_PRESETS = {
  default: {},
  file: { mode: "file" },
  symbol: { mode: "symbol" },
  "symbol-revalidate": { mode: "symbol", revalidateNoise: true },
  expanded: { mode: "expanded", propagation: "direct", dependencies: "refresh" },
  "expanded-closure": { mode: "expanded", propagation: "closure", dependencies: "refresh" },
} as const satisfies Record<string, Partial<ImpactPolicy>>;
type ImpactPreset = keyof typeof IMPACT_PRESETS;
const isImpactPreset = (value: string): value is ImpactPreset => Object.hasOwn(IMPACT_PRESETS, value);

/** The EvidencePack configuration as a treatment records it (COD-204). */
function evidenceTreatment(
  options: AskEvidenceOptions,
): NonNullable<BenchFingerprint["treatment"]["evidence"]> {
  const config = resolveEvidenceConfig(options.config);
  const strategy = STRATEGY_IDENTITY[options.strategy ?? DEFAULT_RETRIEVAL_STRATEGY];
  return {
    version: EVIDENCE_PACK_VERSION,
    workflows: ["qa"],
    retrieval: strategy.name,
    retrievalVersion: strategy.version,
    candidateCap: options.candidateCap ?? DEFAULT_WIKI_CANDIDATE_CAP,
    budgetTokens: config.budgetTokens,
    weights: { ...config.weights },
    minScore: config.minScore,
    maxItems: config.maxItems,
    overflow: config.overflow,
    minPartialTokens: config.minPartialTokens,
    charsPerToken: config.charsPerToken,
  };
}

function parseArgs(argv: readonly string[]): Args {
  const args: Args = {
    set: "smoke",
    trials: DEFAULT_TRIALS,
    agentId: DEFAULT_AGENT,
    model: DEFAULT_MODEL,
    effort: DEFAULT_EFFORT,
    manifest: DEFAULT_MANIFEST,
    transcripts: false,
    cases: [],
    tools: "baseline",
    evidenceBudget: null,
    retrieval: null,
    impact: null,
    routing: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    const need = () => {
      if (value === undefined || value.startsWith("--")) {
        throw new UsageError(`${flag} needs a value`);
      }
      i += 1;
      return value;
    };

    switch (flag) {
      case "--set": {
        const v = need();
        if (v !== "smoke" && v !== "blessed") {
          throw new UsageError(`--set must be "smoke" or "blessed", got "${v}"`);
        }
        args.set = v;
        break;
      }
      case "--trials": {
        const n = Number(need());
        if (!Number.isInteger(n) || n < 1) {
          throw new UsageError("--trials must be a positive integer");
        }
        args.trials = n;
        break;
      }
      case "--agent":
        args.agentId = need();
        // A reference config picks its own model/effort from its catalog entry.
        if (args.agentId !== DEFAULT_AGENT) {
          args.model = undefined;
          args.effort = undefined;
        }
        break;
      case "--model":
        args.model = need();
        break;
      case "--effort":
        args.effort = need();
        break;
      case "--manifest":
        args.manifest = need();
        break;
      case "--transcripts":
        args.transcripts = true;
        break;
      case "--case":
        args.cases.push(need());
        break;
      case "--tools": {
        const v = need();
        if (v !== "baseline" && v !== "symbols") {
          throw new UsageError(`--tools must be "baseline" or "symbols", got "${v}"`);
        }
        args.tools = v;
        break;
      }
      case "--evidence": {
        const n = Number(need());
        if (!Number.isInteger(n) || n < 1) {
          throw new UsageError("--evidence must be a positive token budget");
        }
        args.evidenceBudget = n;
        break;
      }
      case "--retrieval": {
        const v = need();
        if (!isRetrievalStrategy(v)) {
          throw new UsageError(`--retrieval must be one of ${RETRIEVAL_STRATEGIES.join(", ")}, got "${v}"`);
        }
        args.retrieval = v;
        break;
      }
      case "--routing":
        args.routing = true;
        break;
      case "--impact": {
        const v = need();
        if (!isImpactPreset(v)) {
          throw new UsageError(`--impact must be one of ${Object.keys(IMPACT_PRESETS).join(", ")}, got "${v}"`);
        }
        args.impact = v;
        break;
      }
      case "--help":
      case "-h":
        throw new UsageError("");
      default:
        throw new UsageError(`unknown flag "${flag}"`);
    }
  }

  if (args.retrieval !== null && args.evidenceBudget === null) {
    throw new UsageError("--retrieval needs --evidence: retrieval only feeds an EvidencePack");
  }
  const refusal = args.routing ? routingRefusal(args) : null;
  if (refusal) throw new UsageError(refusal);
  return args;
}

const USAGE = `
codewiki bench — measure a frozen Agent configuration against gold evidence

  pnpm bench [--set smoke|blessed] [--trials N] [--agent ID]
             [--model M] [--effort E] [--manifest PATH] [--transcripts]
             [--case ID]... [--tools baseline|symbols] [--evidence TOKENS]
             [--retrieval lexical|expanded|hybrid|reranked]
             [--impact default|file|symbol|symbol-revalidate|expanded|expanded-closure]
             [--routing]

Defaults reproduce the COD-205 baseline treatment:
  --agent ${DEFAULT_AGENT} --model ${DEFAULT_MODEL} --effort ${DEFAULT_EFFORT} --trials ${DEFAULT_TRIALS}

A smoke run is one case per workflow: it measures variance, not coverage,
and is never a baseline. Only a blessed run writes into bench/results/.
--case runs just the named cases, from any set; the result is local and
is not comparable with a full run. --tools symbols gives a native API Agent
the symbol-aware tools (COD-211); the treatment records it. A CLI Agent
declares its own tools, so --tools symbols is refused for one. --evidence
pre-selects an EvidencePack of at most TOKENS into each qa prompt (COD-204);
the treatment records its configuration and each trace its selection.
--retrieval picks the strategy that proposes the pack's candidates
(COD-207; hybrid by default); it needs --evidence. --impact makes each
diff case refresh the Pages an impact plan selects instead of those the
drift check calls stale, and flag the Pages it lists for review (COD-210);
each trace records the plan. --routing routes each qa turn under the Ask
routing policy (COD-208): a question in the routed class runs first on the
cheaper configuration and falls back once to the treatment's Agent; each
trace records the decision and the attempts. It needs the frozen Agent (the
default one), the only configuration routing replaces.

Every trial writes a privacy-safe trace under bench/traces/ (inspect with
pnpm bench:trace). --transcripts also keeps each trial's full prompts and
answers, redacted, under bench/transcripts/. Both keep the newest
${DEFAULT_RETAINED_RUNS} runs.
`.trim();

async function readPromptTemplates(
  repoRoot: string,
): Promise<{ path: string; contents: string }[]> {
  return Promise.all(
    PROMPT_TEMPLATE_SOURCES.map(async (path) => ({
      path,
      contents: await readFile(join(repoRoot, path), "utf8"),
    })),
  );
}

async function main(): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    const message = (err as Error).message;
    if (message) console.error(`error: ${message}\n`);
    console.error(USAGE);
    return message ? 2 : 0;
  }

  const repoRoot = process.cwd();

  // 1. Manifest — the environment half of the run's identity.
  const manifest = await loadManifest(join(repoRoot, args.manifest)).catch(
    (err: unknown) => {
      throw err instanceof ManifestError ? err : err;
    },
  );
  let cases = selectCases(manifest, args.set);
  if (args.cases.length) {
    const unknown = args.cases.filter((id) => !manifest.cases.some((c) => c.id === id));
    if (unknown.length) {
      console.error(`error: no case with id ${unknown.map((id) => `"${id}"`).join(", ")}`);
      return 2;
    }
    cases = manifest.cases.filter((c) => args.cases.includes(c.id));
  }
  if (!cases.length) {
    console.error(`error: no cases in set "${args.set}"`);
    return 1;
  }

  // 2. Agent — resolved before any expensive setup, so a missing credential
  //    fails in a second rather than after a worktree checkout.
  const resolved = await resolveAgent({
    agentId: args.agentId,
    model: args.model,
    effort: args.effort,
    policy: { capacityKey: repoRoot },
    repositoryTools: args.tools,
  });
  if (!resolved.ok) {
    console.error(
      [
        `error: cannot resolve Agent "${args.agentId}": ${resolved.message}`,
        "",
        "A baseline must come from a real Agent. The runner will not substitute",
        "fabricated results. " + credentialHint(args.agentId),
      ].join("\n"),
    );
    return 1;
  }
  const agent = resolved.agent;
  const runtimePolicy = runtimePolicyOf(agent);
  const tools = repositoryToolsTreatment(args.tools, {
    id: agent.id,
    nativeRuntime: runtimePolicy !== null,
  });
  if (!tools.ok) {
    console.error(`error: ${tools.message}`);
    return 2;
  }

  // 3. Treatment — what this run is experimenting with.
  const repositoryAccess: Record<BenchWorkflow, "none" | "scoped" | "full"> = {
    qa: "full",
    flow: "full",
    diff: "full",
  };
  const evidence: AskEvidenceOptions | null =
    args.evidenceBudget !== null
      ? {
          config: resolveEvidenceConfig({ budgetTokens: args.evidenceBudget }),
          candidateCap: DEFAULT_WIKI_CANDIDATE_CAP,
          strategy: args.retrieval ?? DEFAULT_RETRIEVAL_STRATEGY,
        }
      : null;
  const treatment: BenchFingerprint["treatment"] = {
    agent: {
      id: agent.id,
      model: agent.model ?? null,
      effort: agent.effort ?? null,
      // From the catalog, not from `toolChannel`: those answer different
      // questions (how tools reach the model vs. how the process is invoked),
      // and they only coincide for today's three entries.
      transport: AGENTS.find((e) => e.id === agent.id)?.transport ?? "cli",
      version: agent.version ?? null,
    },
    repositoryAccess,
    budgets: {
      // The runtime's own policy when it drives this Agent (COD-206); the
      // frozen defaults otherwise, as before.
      maxToolRounds: runtimePolicy?.maxToolRounds ?? DEFAULT_RUNTIME_POLICY.maxToolRounds,
      maxToolResultChars: MAX_TOOL_RESULT_CHARS,
      maxInvocationToolChars: MAX_INVOCATION_TOOL_CHARS,
      maxOutputTokens: runtimePolicy?.maxOutputTokens ?? DEFAULT_RUNTIME_POLICY.maxOutputTokens,
    },
    promptTemplateDigest: digestPromptTemplates(await readPromptTemplates(repoRoot)),
    // The CodeWiki doing the documenting, distinct from the anchor, which
    // pins what is documented. COD-211 moves this and leaves the anchor alone.
    codewikiSha: await systemGit.headSha(repoRoot).then((head) => (head.ok ? head.value : null)),
    ...tools.treatment,
    ...(evidence ? { evidence: evidenceTreatment(evidence) } : {}),
    ...(args.routing
      ? {
          routing: {
            version: ASK_ROUTING_VERSION,
            policy: DEFAULT_ASK_ROUTING_POLICY,
            routed: { ...ROUTED_ASK_CONFIGURATION },
            fallback: { ...FROZEN_ASK_CONFIGURATION },
            routedRuntimePolicy: { ...ROUTED_RUNTIME_POLICY },
            // A routed attempt reads the caller's pack when there is one.
            evidence: evidenceTreatment(evidence ?? ROUTED_EVIDENCE),
          },
        }
      : {}),
    ...(args.impact
      ? {
          impact: {
            version: IMPACT_POLICY_VERSION,
            preset: args.impact,
            policy: resolveImpactPolicy(IMPACT_PRESETS[args.impact]),
          },
        }
      : {}),
  };
  const environment: BenchFingerprint["environment"] = {
    manifestDigest: digestManifest(manifest),
    caseSet: args.set,
    scorerVersion: manifest.scorerVersion,
    trials: args.trials,
    // Present only when filtered, so a partial run never lines up with a full one.
    ...(args.cases.length ? { caseIds: cases.map((c) => c.id) } : {}),
  };

  console.log(
    [
      `manifest   ${args.manifest} (${cases.length} case(s) in "${args.set}")`,
      `agent      ${treatment.agent.id} · ${treatment.agent.model ?? "—"} · ${treatment.agent.effort ?? "—"} · ${treatment.agent.transport}`,
      `anchor     ${manifest.anchor}`,
      `trials     ${args.trials}`,
      "",
    ].join("\n"),
  );

  // 4. Anchor + gold precheck. A gold Page that no longer resolves must stop
  //    the run: left alone it scores zero and reads as "the Agent got worse".
  // Gold precheck before anything is spent — once per distinct anchor, because
  // a diff case's gold describes the wiki at *its* shaBefore, not the
  // manifest's.
  const gaps: GoldGap[] = [];
  for (const [sha, group] of casesByAnchor(manifest, cases)) {
    gaps.push(
      ...(await withAnchor(repoRoot, sha, (anchor) => precheckGold(group, anchor.wikiDir))),
    );
  }
  if (gaps.length > 0) {
    console.error(describeGoldGaps(gaps, manifest.anchor));
    return 1;
  }
  console.log(
    `gold       ${cases.length} case(s) verified at ` +
      [...casesByAnchor(manifest, cases).keys()].join(", "),
  );

  const runId = newRunId(new Date(), randomBytes(2).toString("hex"));
  const trials: BenchTrial[] = [];
  const secrets = args.transcripts ? await allKnownSecrets() : null;

  for (const benchCase of cases) {
    for (let trialIndex = 0; trialIndex < args.trials; trialIndex += 1) {
      const trial = await runTrial({
        runId,
        benchCase,
        trialIndex,
        agent,
        repoRoot,
        anchorSha: manifest.anchor,
        treatment,
        runtimePolicy,
        evidence,
        secrets,
      });
      trials.push(trial);
      console.log(
        `  ${benchCase.id} #${trialIndex + 1}  ${trial.success ? "pass" : "fail"}` +
          `  ${(trial.durationMs / 1000).toFixed(1)}s` +
          (trial.failure ? `  ${trial.failure}` : ""),
      );
    }
  }

  const run = aggregateRun(runId, { environment, treatment }, trials);
  const written = await writeRunArtifacts(repoRoot, run, trials, {
    local: args.cases.length > 0,
  });
  await pruneRuns(repoRoot, TRACES_DIR, DEFAULT_RETAINED_RUNS);
  if (args.transcripts) await pruneRuns(repoRoot, TRANSCRIPTS_DIR, DEFAULT_RETAINED_RUNS);

  console.log(
    [
      "",
      `report     ${written.reportPath}`,
      `trials     ${written.trialsPath}`,
      `traces     ${join(TRACES_DIR, runId)} (pnpm bench:trace ${runId})`,
      ...(args.transcripts ? [`transcripts ${join(TRANSCRIPTS_DIR, runId)}`] : []),
    ].join("\n"),
  );
  return 0;
}

/**
 * Run one trial end to end.
 *
 * Every trial gets its own worktree. `flow` writes a Page into the checkout, and
 * a Page left behind would appear in the next trial's prompt through the
 * existing-Pages section — trial 2 would be answering a different question than
 * trial 1, which is precisely the confound the anchor exists to prevent. It also
 * means the benchmark never writes into the real repository.
 *
 * Nothing here throws. A trial that fails is recorded with its category and the
 * loop continues: one bad case must not abort the cases around it.
 *
 * Every trial is traced (COD-209); the trace is also where its read-path
 * retrieval comes from. Its transcript is written only when `secrets` is set,
 * which is what `--transcripts` turns on.
 */
async function runTrial(input: {
  runId: string;
  benchCase: BenchCase;
  trialIndex: number;
  agent: Agent;
  repoRoot: string;
  anchorSha: string;
  treatment: BenchFingerprint["treatment"];
  runtimePolicy: NativeRuntimePolicy | null;
  evidence: AskEvidenceOptions | null;
  secrets: readonly string[] | null;
}): Promise<BenchTrial> {
  const { runId, benchCase, trialIndex, repoRoot, anchorSha, treatment } = input;
  const label = `${benchCase.id}-${trialIndex + 1}`;
  const invocations: Invocation[] = [];
  const trace = createTraceRecorder();
  trace.record({
    kind: "trial-start",
    schemaVersion: TRACE_SCHEMA_VERSION,
    runId,
    caseId: benchCase.id,
    workflow: benchCase.workflow,
    trialIndex,
    agent: treatment.agent,
    promptTemplateDigest: treatment.promptTemplateDigest,
    codewikiSha: treatment.codewikiSha,
    budgets: treatment.budgets,
    runtimePolicy: input.runtimePolicy,
    // Only an Agent the native runtime drives declares CodeWiki's repository
    // tools; a CLI Agent's are its own, so it records no set at all.
    ...(input.runtimePolicy ? { repositoryTools: treatment.repositoryTools ?? "baseline" } : {}),
    ...(treatment.evidence ? { evidence: treatment.evidence } : {}),
    ...(treatment.impact ? { impact: treatment.impact } : {}),
    ...(treatment.routing ? { routing: treatment.routing } : {}),
  });
  // One invocation sequence and one sink for every Agent the trial runs, so
  // a routed attempt and its fallback are both counted and traced (COD-208).
  const nextInvocation = invocationCounter();
  const record = (inv: Invocation) => invocations.push(inv);
  const agent = recordingAgent(input.agent, record, trace, nextInvocation);
  const routing: AskRoutingOptions | null = treatment.routing
    ? {
        enabled: true,
        policy: treatment.routing.policy,
        createAgent: routedAgentBuilder({
          capacityKey: repoRoot,
          repositoryTools: treatment.repositoryTools ?? "baseline",
          record,
          trace,
          nextInvocation,
        }),
        onRecord: (routingRecord) => trace.record({ kind: "ask-routing", routing: routingRecord }),
        onPack: (pack) => trace.record({ kind: "evidence-pack", pack: evidencePackSummary(pack) }),
      }
    : null;

  const startedAt = Date.now();
  let verdict: ScorerVerdict | null = null;
  let workflowFailure: BenchFailureCategory | null = null;
  let thrown = false;

  try {
    const result = await withCaseAnchor(repoRoot, benchCase, anchorSha, (anchor) =>
      driveCase(benchCase, agent, anchor, {
        ...(input.evidence ? { evidence: input.evidence } : {}),
        onEvidencePack: (pack) =>
          trace.record({ kind: "evidence-pack", pack: evidencePackSummary(pack) }),
        ...(treatment.impact ? { impact: treatment.impact.policy } : {}),
        onImpactPlan: (plan) => trace.record({ kind: "impact-plan", plan: impactTraceSummary(plan) }),
        ...(routing ? { routing } : {}),
      }),
    );
    verdict = result.verdict;
    // A Page that never validated is a failed trial, not one that scored zero:
    // the Agent produced no artifact at all, and the distinction is what tells
    // "missed the gold" apart from "produced nothing".
    if (result.workflow === "flow" && !result.output.validationPassed) {
      workflowFailure = "validation-failed";
    }
    if (result.workflow === "flow") {
      // Only the attempt count is known, so every attempt before the last failed.
      const { validationAttempt, validationPassed } = result.output;
      const attempts: (1 | 2)[] = validationAttempt === 2 ? [1, 2] : [1];
      for (const attempt of attempts) {
        trace.record({
          kind: "validation",
          attempt,
          passed: attempt === validationAttempt && validationPassed,
        });
      }
    }
  } catch (err) {
    thrown = true;
    console.error(`  ! ${benchCase.id} #${trialIndex + 1}: ${(err as Error).message}`);
  }

  if (input.secrets) {
    await writeTranscript(repoRoot, runId, label, invocations, input.secrets);
  }

  const trial = buildTrial({
    runId,
    caseId: benchCase.id,
    workflow: benchCase.workflow,
    trialIndex,
    durationMs: Date.now() - startedAt,
    calls: invocations.map(toCall),
    verdict,
    thrown,
    workflowFailure,
    toolRetrieval: traceToolRetrieval(trace.events(), goldFilesOf(benchCase)),
  });
  trace.record({
    kind: "trial-end",
    success: trial.success,
    failure: trial.failure,
    durationMs: trial.durationMs,
    scores: trial.scores,
    toolRetrieval: trial.toolRetrieval,
  });
  await writeTrace(repoRoot, runId, label, trace.events());
  return trial;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? `error: ${err.message}` : err);
    process.exit(1);
  },
);
