/**
 * The benchmark trace (COD-209): one bounded, versioned event sequence per
 * trial that explains its result, from the case and treatment down to every
 * provider round, retry and tool call.
 *
 * Privacy is by construction, as in `types.ts`: an event holds counts, timings,
 * bounded categories, digests, and repository-relative paths the tools
 * themselves resolved inside the invocation's file universe. Never a prompt, a
 * tool argument, a tool result, source text, reasoning, or provider prose.
 * Those stay in the opt-in transcript (`serialize.ts`), a separate file under a
 * separate gitignored directory.
 *
 * Pure: recording, reading back, summarizing and comparing. The runner owns
 * the files.
 */

import { createHash } from "node:crypto";

import type { AgentTerminalReason, AgentTraceEvent, AgentUsage } from "@/lib/agents/agent";
import type { NativeRuntimePolicy } from "@/lib/agents/runtime/policy";
import type { ImpactTraceSummary } from "@/lib/drift/impact";
import type { AskRoutingRecord } from "@/lib/wiki/search/ask-routing";
import type { EvidencePackSummary } from "@/lib/evidence/pack";

import { scoreToolRetrieval } from "./scorers";
import type {
  BenchCase,
  BenchFailureCategory,
  BenchScores,
  BenchTreatment,
  BenchWorkflow,
  Observed,
  ToolRetrieval,
} from "./types";

/** Bumped when an event's field changes meaning or goes away; additions keep it. */
export const TRACE_SCHEMA_VERSION = 1;

/**
 * Events one trial may record before the rest are counted rather than kept.
 * The frozen baseline's worst case is 25 rounds of a few tool calls each, so
 * this bounds a runaway loop's file without touching a real run.
 */
export const MAX_TRACE_EVENTS = 2_000;

type AgentStep = AgentTraceEvent & { invocation: number };

export type TraceEvent =
  | {
      kind: "trial-start";
      schemaVersion: typeof TRACE_SCHEMA_VERSION;
      runId: string;
      caseId: string;
      workflow: BenchWorkflow;
      trialIndex: number;
      agent: BenchTreatment["agent"];
      /** The treatment's prompt version: a digest of the prompt templates. */
      promptTemplateDigest: string;
      codewikiSha: string | null;
      /** The treatment's tool and output budgets. */
      budgets?: BenchTreatment["budgets"];
      /** The native runtime's limits (COD-206); null for a CLI Agent, which has none. */
      runtimePolicy?: NativeRuntimePolicy | null;
      /**
       * The repository tools the Agent declared (COD-211). Absent for a CLI
       * Agent, whose tools are its own.
       */
      repositoryTools?: "baseline" | "symbols";
      /** The EvidencePack configuration (COD-204), when the treatment has one. */
      evidence?: BenchTreatment["evidence"];
      /** The impact policy a diff case plans its refresh under (COD-210), when the treatment has one. */
      impact?: BenchTreatment["impact"];
      /** The Ask routing policy (COD-208), when the treatment has one. */
      routing?: BenchTreatment["routing"];
    }
  /**
   * The EvidencePack a workflow selected before invoking the Agent (COD-204):
   * identifiers, scores, forms, digests and reasons, never the evidence text.
   */
  | { kind: "evidence-pack"; pack: EvidencePackSummary }
  /**
   * The impact plan a diff case refreshed from (COD-210): Page ids, reasons,
   * confidences and evidence-chain digests, never slugs or the chains.
   */
  | { kind: "impact-plan"; plan: ImpactTraceSummary }
  /**
   * How an Ask turn was routed (COD-208): the decision with its reasons,
   * confidence and bounded features, then each attempt's configuration,
   * outcome, cause and duration. Never the question or the answer.
   */
  | { kind: "ask-routing"; routing: AskRoutingRecord }
  | {
      kind: "invocation-start";
      /** 1-based within the trial. */
      invocation: number;
      /** The prompt's identity, never its text. */
      promptDigest: string;
      promptChars: number;
      /** The pipeline stage's bounded label (`AgentAttribution.stage`), when given. */
      stage?: string;
    }
  | AgentStep
  | {
      kind: "invocation-end";
      invocation: number;
      transport: "api" | "cli" | "unknown";
      terminalReason: AgentTerminalReason;
      durationMs: number;
      apiRounds?: number;
      retries?: number;
      usage?: AgentUsage;
    }
  | { kind: "validation"; attempt: 1 | 2; passed: boolean }
  | {
      kind: "trial-end";
      success: boolean;
      failure: BenchFailureCategory | null;
      durationMs: number;
      scores: BenchScores | null;
      toolRetrieval: Observed<ToolRetrieval>;
    }
  /** Recorded last when events were dropped past {@link MAX_TRACE_EVENTS}. */
  | { kind: "truncated"; dropped: number };

/** Kinds that frame the trial and are kept past the cap, so a capped trace still says how it ended. */
const FRAME_KINDS = new Set<TraceEvent["kind"]>([
  "trial-start",
  "evidence-pack",
  "impact-plan",
  "ask-routing",
  "invocation-end",
  "validation",
  "trial-end",
]);

/** A short, stable identity for a prompt. */
export function digestText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export type TraceRecorder = {
  record(event: TraceEvent): void;
  /** The trial's events, with a `truncated` marker when any were dropped. */
  events(): TraceEvent[];
};

/**
 * Collect one trial's events in memory, bounded. Past the cap, steps are
 * counted, not kept; the frame events always are.
 */
export function createTraceRecorder(maxEvents = MAX_TRACE_EVENTS): TraceRecorder {
  const kept: TraceEvent[] = [];
  let steps = 0;
  let dropped = 0;
  return {
    record(event) {
      if (!FRAME_KINDS.has(event.kind)) {
        if (steps >= maxEvents) {
          dropped += 1;
          return;
        }
        steps += 1;
      }
      kept.push(event);
    },
    events() {
      return dropped > 0 ? [...kept, { kind: "truncated", dropped }] : [...kept];
    },
  };
}

/**
 * The repository files a trial's tools read, in first-touch order: a file read
 * again later keeps its first position, which is what `scoreToolRetrieval`'s
 * @K measures.
 */
export function readSequence(events: readonly TraceEvent[]): string[] {
  const seen = new Set<string>();
  const order: string[] = [];
  for (const event of events) {
    if (event.kind !== "tool") continue;
    for (const read of event.observation.read ?? []) {
      if (seen.has(read.path)) continue;
      seen.add(read.path);
      order.push(read.path);
    }
  }
  return order;
}

/**
 * Whether the trace saw every read the trial made. Only an invocation whose
 * adapter ran its own loop emits tool events, so one CLI invocation, or an
 * invocation that never reported how it ended, leaves the read path
 * unobserved; so does a capped trace, whose later reads were dropped.
 */
export function readPathObserved(events: readonly TraceEvent[]): boolean {
  const ends = events.filter((event) => event.kind === "invocation-end");
  const starts = events.filter((event) => event.kind === "invocation-start");
  if (ends.length === 0 || ends.length !== starts.length) return false;
  if (events.some((event) => event.kind === "truncated")) return false;
  return ends.every((event) => event.transport === "api");
}

/**
 * The repository files a case's gold lives in, or null when its gold is not
 * repository files. Only `required` counts: `acceptable` earns no credit
 * elsewhere either. `diff` reads source, but has no driver yet.
 */
export function goldFilesOf(benchCase: BenchCase): string[] | null {
  if (benchCase.workflow !== "flow") return null;
  return [...new Set(benchCase.gold.references.required.map((ref) => ref.path))];
}

/**
 * Read-path retrieval for a trial, or unavailable. `goldFiles` is null for a
 * workflow whose gold is not repository files (`qa` reads Pages).
 */
export function traceToolRetrieval(
  events: readonly TraceEvent[],
  goldFiles: readonly string[] | null,
): Observed<ToolRetrieval> {
  if (goldFiles === null || goldFiles.length === 0 || !readPathObserved(events)) {
    return { source: "unavailable" };
  }
  return { source: "provider", value: scoreToolRetrieval(readSequence(events), goldFiles) };
}

/** One event per line, which is what lets a crashed run leave a readable prefix. */
export function traceToJsonl(events: readonly TraceEvent[]): string {
  return events.map((event) => JSON.stringify(event)).join("\n") + "\n";
}

/* ------------------------------------------------------------------ */
/* Reading a trace back                                                */
/* ------------------------------------------------------------------ */

export type ParsedTrace = {
  events: TraceEvent[];
  /** Why lines were skipped, or why the whole file was refused. Never fatal. */
  problems: string[];
};

const KNOWN_KINDS = new Set<string>([
  "trial-start",
  "evidence-pack",
  "impact-plan",
  "ask-routing",
  "invocation-start",
  "round",
  "retry",
  "tool",
  "invocation-end",
  "validation",
  "trial-end",
  "truncated",
]);

/**
 * Parse one trial's JSONL. Tolerant by design: a run that crashed leaves a
 * partial file, and a newer CodeWiki may add kinds this one does not know, so
 * unreadable lines and unknown kinds are reported and skipped, never thrown.
 * A different schema version is refused whole, since its fields may mean
 * something else.
 */
export function parseTrace(text: string): ParsedTrace {
  const events: TraceEvent[] = [];
  const problems: string[] = [];
  const lines = text.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      problems.push(`line ${index + 1} is not JSON`);
      continue;
    }
    const kind = (value as { kind?: unknown } | null)?.kind;
    if (typeof kind !== "string" || !KNOWN_KINDS.has(kind)) {
      problems.push(`line ${index + 1} has an unknown kind`);
      continue;
    }
    if (kind === "trial-start") {
      const version = (value as { schemaVersion?: unknown }).schemaVersion;
      if (version !== TRACE_SCHEMA_VERSION) {
        return {
          events: [],
          problems: [`schema version ${String(version)}; this CodeWiki reads ${TRACE_SCHEMA_VERSION}`],
        };
      }
    }
    events.push(value as TraceEvent);
  }
  if (!events.some((event) => event.kind === "trial-start")) {
    problems.push("no trial-start event");
  }
  return { events, problems };
}

/* ------------------------------------------------------------------ */
/* Summaries and comparison                                            */
/* ------------------------------------------------------------------ */

export type TrialTraceSummary = {
  caseId: string;
  trialIndex: number;
  workflow: BenchWorkflow | null;
  /** False when the trace has no trial-end: the run crashed or is still going. */
  complete: boolean;
  success: boolean | null;
  failure: BenchFailureCategory | null;
  durationMs: number | null;
  invocations: number;
  rounds: number;
  retries: number;
  /** Tool calls by tool name. */
  toolCalls: Record<string, number>;
  /** Tool calls by outcome other than `ok`. */
  toolProblems: Record<string, number>;
  filesRead: string[];
  usage: { inputTokens: number; outputTokens: number } | null;
  terminalReasons: AgentTerminalReason[];
  validationAttempts: number;
  toolRetrieval: Observed<ToolRetrieval> | null;
  truncated: boolean;
  /** The EvidencePack the trial selected (COD-204), reduced to its size. */
  evidence: { packId: string; budgetTokens: number; usedTokens: number; items: number } | null;
  /** The impact plan a diff trial refreshed from (COD-210), reduced to its size. */
  impact: { planId: string; selected: number; review: number; fallback: string | null } | null;
  /** How the trial's Ask turn was routed (COD-208). */
  routing: { route: "routed" | "fallback"; attempts: number; fallback: string | null } | null;
};

function bump(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

export function summarizeTrial(events: readonly TraceEvent[]): TrialTraceSummary {
  const start = events.find((event) => event.kind === "trial-start");
  const end = events.find((event) => event.kind === "trial-end");
  const toolCalls: Record<string, number> = {};
  const toolProblems: Record<string, number> = {};
  let rounds = 0;
  let retries = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let measured = false;
  const terminalReasons: AgentTerminalReason[] = [];
  for (const event of events) {
    if (event.kind === "round") rounds += 1;
    if (event.kind === "retry") retries += 1;
    if (event.kind === "tool") {
      bump(toolCalls, event.tool);
      if (event.observation.outcome !== "ok") bump(toolProblems, event.observation.outcome);
    }
    if (event.kind === "invocation-end") {
      terminalReasons.push(event.terminalReason);
      if (event.usage) {
        inputTokens += event.usage.inputTokens;
        outputTokens += event.usage.outputTokens;
        measured = true;
      }
    }
  }
  return {
    caseId: start?.caseId ?? "(unknown)",
    trialIndex: start?.trialIndex ?? -1,
    workflow: start?.workflow ?? null,
    complete: end !== undefined,
    success: end?.success ?? null,
    failure: end?.failure ?? null,
    durationMs: end?.durationMs ?? null,
    invocations: events.filter((event) => event.kind === "invocation-start").length,
    rounds,
    retries,
    toolCalls,
    toolProblems,
    filesRead: readSequence(events),
    usage: measured ? { inputTokens, outputTokens } : null,
    terminalReasons,
    validationAttempts: events.filter((event) => event.kind === "validation").length,
    toolRetrieval: end?.toolRetrieval ?? null,
    truncated: events.some((event) => event.kind === "truncated"),
    evidence: evidenceOf(events),
    impact: impactOf(events),
    routing: routingOf(events),
  };
}

function routingOf(events: readonly TraceEvent[]): TrialTraceSummary["routing"] {
  const event = events.find((e) => e.kind === "ask-routing");
  if (!event) return null;
  const { decision, attempts, fallback } = event.routing;
  return { route: decision.route, attempts: attempts.length, fallback };
}

function evidenceOf(events: readonly TraceEvent[]): TrialTraceSummary["evidence"] {
  const event = events.find((e) => e.kind === "evidence-pack");
  if (!event) return null;
  const { packId, budgetTokens, usedTokens, items } = event.pack;
  return { packId, budgetTokens, usedTokens, items: items.length };
}

function impactOf(events: readonly TraceEvent[]): TrialTraceSummary["impact"] {
  const event = events.find((e) => e.kind === "impact-plan");
  if (!event) return null;
  const { planId, selected, review, fallback } = event.plan;
  return { planId, selected: selected.length, review: review.length, fallback };
}

/**
 * One case's trials from one run, reduced to the numbers a comparison lines up.
 * Means cover the complete trials only: a crashed trial's trace stops wherever
 * the crash did, so its counts are not a measurement. They are null when no
 * trial completed.
 */
export type CaseTraceStats = {
  n: number;
  /** Trials whose trace reached trial-end. */
  complete: number;
  successRate: number | null;
  meanRounds: number | null;
  meanToolCalls: number | null;
  meanFilesRead: number | null;
  /** Null unless every complete trial measured it, as in `aggregate.ts`. */
  meanInputTokens: number | null;
  /** Null unless every complete trial observed its read path. */
  meanRecallAt5: number | null;
  failures: Record<string, number>;
};

function mean(values: readonly number[]): number | null {
  return values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : null;
}

/** The mean of a metric only when every trial observed it; one gap makes it unknown. */
function meanOfAll(values: readonly (number | null)[]): number | null {
  return values.every((v) => v !== null) ? mean(values as number[]) : null;
}

export function caseStats(trials: readonly TrialTraceSummary[]): CaseTraceStats {
  const failures: Record<string, number> = {};
  for (const trial of trials) if (trial.failure) bump(failures, trial.failure);
  const done = trials.filter((t) => t.complete);
  return {
    n: trials.length,
    complete: done.length,
    successRate: mean(done.map((t) => (t.success ? 1 : 0))),
    meanRounds: mean(done.map((t) => t.rounds)),
    meanToolCalls: mean(done.map((t) => Object.values(t.toolCalls).reduce((a, b) => a + b, 0))),
    meanFilesRead: mean(done.map((t) => t.filesRead.length)),
    meanInputTokens: meanOfAll(done.map((t) => t.usage?.inputTokens ?? null)),
    meanRecallAt5: meanOfAll(
      done.map((t) =>
        t.toolRetrieval?.source === "provider" ? t.toolRetrieval.value.recallAt5 : null,
      ),
    ),
    failures,
  };
}

export type CaseComparison = {
  caseId: string;
  a: CaseTraceStats | null;
  b: CaseTraceStats | null;
};

function byCase(trials: readonly TrialTraceSummary[]): Map<string, TrialTraceSummary[]> {
  const groups = new Map<string, TrialTraceSummary[]>();
  for (const trial of trials) {
    const group = groups.get(trial.caseId);
    if (group) group.push(trial);
    else groups.set(trial.caseId, [trial]);
  }
  return groups;
}

/** Line two runs up case by case; a case only one run holds is kept, with the other side null. */
export function compareRuns(
  a: readonly TrialTraceSummary[],
  b: readonly TrialTraceSummary[],
): CaseComparison[] {
  const left = byCase(a);
  const right = byCase(b);
  const ids = [...new Set([...left.keys(), ...right.keys()])];
  return ids.map((caseId) => ({
    caseId,
    a: left.has(caseId) ? caseStats(left.get(caseId)!) : null,
    b: right.has(caseId) ? caseStats(right.get(caseId)!) : null,
  }));
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

/** A count or mean: whole numbers stay whole. */
const fmt = (n: number | null, digits = 1): string =>
  n === null ? "—" : Number.isInteger(n) ? String(n) : n.toFixed(digits);

/** A rate in [0, 1]: always two places, so a column of them lines up. */
const ratio = (n: number | null): string => (n === null ? "—" : n.toFixed(2));

function counts(record: Record<string, number>): string {
  const entries = Object.entries(record);
  return entries.length ? entries.map(([k, v]) => `${k}×${v}`).join(" ") : "—";
}

/** One run's trials, one block each. */
export function renderRunTrace(runId: string, trials: readonly TrialTraceSummary[]): string {
  const lines = [`trace ${runId} · ${trials.length} trial(s)`, ""];
  for (const t of trials) {
    const retrieval =
      t.toolRetrieval?.source === "provider"
        ? `R@3 ${ratio(t.toolRetrieval.value.recallAt3)} · R@5 ${ratio(t.toolRetrieval.value.recallAt5)} · RR ${ratio(t.toolRetrieval.value.reciprocalRank)}`
        : "unavailable";
    lines.push(
      `${t.caseId} #${t.trialIndex + 1}  ${
        t.complete ? (t.success ? "pass" : `fail${t.failure ? ` (${t.failure})` : ""}`) : "INCOMPLETE"
      }${t.durationMs === null ? "" : `  ${(t.durationMs / 1000).toFixed(1)}s`}${t.truncated ? "  [truncated]" : ""}`,
      `  invocations ${t.invocations} · rounds ${t.rounds} · retries ${t.retries} · ` +
        `tokens ${t.usage ? `${t.usage.inputTokens} in / ${t.usage.outputTokens} out` : "—"}`,
      `  tools ${counts(t.toolCalls)} · problems ${counts(t.toolProblems)}`,
      `  ended ${t.terminalReasons.join(", ") || "—"} · validation attempts ${t.validationAttempts}`,
      `  read retrieval ${retrieval}`,
      `  read path (${t.filesRead.length}) ${t.filesRead.slice(0, 8).join(", ")}${t.filesRead.length > 8 ? ", …" : ""}`,
      ...(t.evidence
        ? [
            `  evidence ${t.evidence.packId.slice(0, 12)} · ${t.evidence.items} items · ${t.evidence.usedTokens}/${t.evidence.budgetTokens} tokens`,
          ]
        : []),
      "",
    );
  }
  return lines.join("\n");
}

/** Two runs, case by case: `a → b` for each figure. */
export function renderComparison(
  runA: string,
  runB: string,
  rows: readonly CaseComparison[],
): string {
  const pair = (
    a: number | null | undefined,
    b: number | null | undefined,
    format: (n: number | null) => string = fmt,
  ) => `${format(a ?? null)} → ${format(b ?? null)}`;
  const incomplete = (s: CaseTraceStats | null) =>
    s && s.complete < s.n ? ` (${s.n - s.complete} incomplete)` : "";
  const lines = [`compare ${runA} → ${runB}`, ""];
  for (const row of rows) {
    lines.push(
      `${row.caseId}  n ${fmt(row.a?.n ?? null)}${incomplete(row.a)} → ${fmt(row.b?.n ?? null)}${incomplete(row.b)}`,
      `  success ${pair(row.a?.successRate, row.b?.successRate, ratio)} · ` +
        `rounds ${pair(row.a?.meanRounds, row.b?.meanRounds)} · ` +
        `tool calls ${pair(row.a?.meanToolCalls, row.b?.meanToolCalls)}`,
      `  files read ${pair(row.a?.meanFilesRead, row.b?.meanFilesRead)} · ` +
        `read R@5 ${pair(row.a?.meanRecallAt5, row.b?.meanRecallAt5, ratio)} · ` +
        `input tokens ${pair(row.a?.meanInputTokens, row.b?.meanInputTokens, (n) => (n === null ? "—" : String(Math.round(n))))}`,
      `  failures ${row.a ? counts(row.a.failures) : "—"} → ${row.b ? counts(row.b.failures) : "—"}`,
      "",
    );
  }
  return lines.join("\n");
}
