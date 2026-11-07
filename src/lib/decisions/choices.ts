import { DECISION_PASS_LIMITS, DECISION_PROVIDERS, type DecisionTask } from "./catalog";
import type { DecisionAnswer, DecisionProvider, DecisionQuestion, DecisionRequest, DecisionResult } from "./provider";
import type { DecisionReviewReport } from "./report";
import { resolveDecisionProvider } from "./resolve";
import type { DecisionSettings } from "./settings";

export function decisionPolicy(settings: DecisionSettings, task: DecisionTask) {
  return DECISION_PROVIDERS.find((p) => p.id === settings.provider)?.models
    .find((m) => m.id === settings.model)?.[task];
}

type DecisionGate = NonNullable<ReturnType<typeof decisionPolicy>>;
type DecisionFailure = Extract<DecisionResult, { ok: false }>["reason"];

/**
 * The provider a pass for `task` asks, with its model's gate, or null: no
 * provider resolves (no key), the catalog holds no gate for the configured
 * model, or the provider resolved is not the configured one. The gate is
 * versioned with the model; confidence thresholds never transfer blindly.
 */
export async function decisionDecider(
  settings: DecisionSettings,
  task: DecisionTask,
  provider?: DecisionProvider | null,
): Promise<{ provider: DecisionProvider; policy: DecisionGate } | null> {
  const policy = decisionPolicy(settings, task);
  if (!policy) return null;
  const resolved = provider === undefined ? await resolveDecisionProvider(settings) : provider;
  if (!resolved || resolved.id !== settings.provider || resolved.model !== settings.model) return null;
  return { provider: resolved, policy };
}

/**
 * One pass's abort scope: the caller's signal joined with the pass deadline
 * ({@link DECISION_PASS_LIMITS}), which covers every request the pass makes.
 */
export function decisionPassScope(caller?: AbortSignal) {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), DECISION_PASS_LIMITS.deadlineMs);
  return {
    signal: caller ? AbortSignal.any([caller, deadline.signal]) : deadline.signal,
    /** Why a pass that stopped early failed: the caller's cancel, then the deadline, then `otherwise`. */
    failure: (otherwise: DecisionFailure): DecisionFailure =>
      caller?.aborted ? "cancelled" : deadline.signal.aborted ? "timeout" : otherwise,
    close: () => clearTimeout(timer),
  };
}

/**
 * Whether a completed reply is one the pass can read: from the configured
 * model, answering exactly the questions asked. Anything else is an invalid
 * response, not a partial answer.
 */
export function isReplyFor(
  result: Extract<DecisionResult, { ok: true }>,
  settings: DecisionSettings,
  questions: DecisionRequest["questions"],
): boolean {
  const keys = Object.keys(questions);
  return result.model === settings.model && Object.keys(result.answers).length === keys.length &&
    keys.every((key) => Object.hasOwn(result.answers, key));
}

/**
 * The option one answer selects, if it is one the question offers, and
 * whether it clears the model's gate: a definite choice (never
 * insufficient_evidence) whose confidence and selected-option probability are
 * finite, within [0, 1], and at least the gate's minimums. Missing confidence
 * is unknown, never an invented perfect score.
 */
export function readChoice(
  policy: DecisionGate,
  question: DecisionQuestion,
  answer: DecisionAnswer | undefined,
): { value: string; accepted: boolean } | null {
  if (answer?.kind !== "choice" || question.kind !== "choice" || !Object.hasOwn(question.options, answer.value)) return null;
  const within = (score: number | undefined, min: number) =>
    score !== undefined && Number.isFinite(score) && score >= min && score <= 1;
  const accepted = answer.value !== "insufficient_evidence" &&
    within(answer.confidence, policy.minConfidence) &&
    within(answer.probabilities?.[answer.value], policy.minProbability);
  return { value: answer.value, accepted };
}

/** One bounded pass. Domain callers own interpretation, fallback, and writes. */
export async function evaluateDecisionChoices(input: {
  task: DecisionTask;
  settings: DecisionSettings;
  request: DecisionRequest;
  provider?: DecisionProvider | null;
  signal?: AbortSignal;
}): Promise<{ accepted: Record<string, string>; raw: Record<string, string>; report: DecisionReviewReport }> {
  const start = Date.now();
  const mode = input.settings.tasks[input.task];
  if (mode === "off") throw new Error("Disabled decision tasks must not evaluate");
  const keys = Object.keys(input.request.questions);
  const report: DecisionReviewReport = {
    at: new Date().toISOString(), task: input.task, mode,
    provider: input.settings.provider, model: input.settings.model,
    policyVersion: decisionPolicy(input.settings, input.task)?.version,
    outcome: mode === "shadow" ? "shadow" : "fallback", baseline: "not-run",
    candidates: keys.length, accepted: 0, abstained: keys.length, compared: 0,
    disagreements: 0, requests: 0, avoidedAgentCalls: 0, decisionMs: 0, totalMs: 0,
  };
  const accepted: Record<string, string> = {};
  const raw: Record<string, string> = {};
  const pass = decisionPassScope(input.signal);
  try {
    if (pass.signal.aborted) { report.reason = "cancelled"; return { accepted, raw, report }; }
    if (!keys.length || keys.length > DECISION_PASS_LIMITS.maxQuestions) { report.reason = "input-limit"; return { accepted, raw, report }; }
    const decider = await decisionDecider(input.settings, input.task, input.provider);
    if (!decider) { report.reason = "unavailable"; return { accepted, raw, report }; }
    const result = await decider.provider.evaluate(input.request, { signal: pass.signal });
    report.requests = result.requests;
    if (result.usage) {
      report.inputTokens = result.usage.inputTokens;
      report.outputTokens = result.usage.outputTokens;
    }
    if (!result.ok || pass.signal.aborted) {
      report.reason = pass.failure(!result.ok ? result.reason : "provider-error");
      return { accepted, raw, report };
    }
    if (!isReplyFor(result, input.settings, input.request.questions)) {
      report.reason = "invalid-response"; return { accepted, raw, report };
    }
    for (const key of keys) {
      const choice = readChoice(decider.policy, input.request.questions[key], result.answers[key]);
      if (!choice) continue;
      raw[key] = choice.value;
      if (choice.accepted) accepted[key] = choice.value;
    }
    report.accepted = Object.keys(accepted).length;
    report.abstained = keys.length - report.accepted;
    if (report.abstained) report.reason = "uncertain";
  } catch {
    report.reason = pass.failure("provider-error");
  } finally {
    pass.close();
    report.decisionMs = Date.now() - start;
    report.totalMs = report.decisionMs;
    if (input.signal?.aborted) { report.outcome = "cancelled"; report.reason = "cancelled"; }
  }
  return { accepted, raw, report };
}
