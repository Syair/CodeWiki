import { DECISION_PASS_LIMITS, DECISION_PROVIDERS, type DecisionTask } from "./catalog";
import type { DecisionProvider, DecisionRequest } from "./provider";
import type { DecisionReviewReport } from "./report";
import { resolveDecisionProvider } from "./resolve";
import type { DecisionSettings } from "./settings";

export function decisionPolicy(settings: DecisionSettings, task: DecisionTask) {
  return DECISION_PROVIDERS.find((p) => p.id === settings.provider)?.models
    .find((m) => m.id === settings.model)?.[task];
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
  const policy = decisionPolicy(input.settings, input.task);
  const keys = Object.keys(input.request.questions);
  const report: DecisionReviewReport = {
    at: new Date().toISOString(), task: input.task, mode,
    provider: input.settings.provider, model: input.settings.model, policyVersion: policy?.version,
    outcome: mode === "shadow" ? "shadow" : "fallback", baseline: "not-run",
    candidates: keys.length, accepted: 0, abstained: keys.length, compared: 0,
    disagreements: 0, requests: 0, avoidedAgentCalls: 0, decisionMs: 0, totalMs: 0,
  };
  const accepted: Record<string, string> = {};
  const raw: Record<string, string> = {};
  const deadline = new AbortController();
  const timeout = setTimeout(() => deadline.abort(), DECISION_PASS_LIMITS.deadlineMs);
  const signal = input.signal ? AbortSignal.any([input.signal, deadline.signal]) : deadline.signal;
  try {
    if (signal.aborted) { report.reason = "cancelled"; return { accepted, raw, report }; }
    if (!keys.length || keys.length > DECISION_PASS_LIMITS.maxQuestions) { report.reason = "input-limit"; return { accepted, raw, report }; }
    const provider = input.provider === undefined ? await resolveDecisionProvider(input.settings) : input.provider;
    if (!policy || !provider || provider.id !== input.settings.provider || provider.model !== input.settings.model) {
      report.reason = "unavailable"; return { accepted, raw, report };
    }
    const result = await provider.evaluate(input.request, { signal });
    report.requests = result.requests;
    if (result.usage) {
      report.inputTokens = result.usage.inputTokens;
      report.outputTokens = result.usage.outputTokens;
    }
    if (!result.ok || signal.aborted) {
      report.reason = input.signal?.aborted ? "cancelled" : deadline.signal.aborted ? "timeout"
        : !result.ok ? result.reason : "provider-error";
      return { accepted, raw, report };
    }
    if (result.model !== input.settings.model || Object.keys(result.answers).length !== keys.length ||
      keys.some((key) => !Object.hasOwn(result.answers, key))) {
      report.reason = "invalid-response"; return { accepted, raw, report };
    }
    for (const key of keys) {
      const answer = result.answers[key];
      const question = input.request.questions[key];
      if (answer?.kind !== "choice" || question.kind !== "choice" || !Object.hasOwn(question.options, answer.value)) continue;
      raw[key] = answer.value;
      if (answer.value !== "insufficient_evidence" && Number.isFinite(answer.confidence) &&
        (answer.confidence ?? 0) >= policy.minConfidence && (answer.confidence ?? 0) <= 1 &&
        Number.isFinite(answer.probabilities?.[answer.value]) &&
        (answer.probabilities?.[answer.value] ?? 0) >= policy.minProbability && (answer.probabilities?.[answer.value] ?? 0) <= 1) accepted[key] = answer.value;
    }
    report.accepted = Object.keys(accepted).length;
    report.abstained = keys.length - report.accepted;
    if (report.abstained) report.reason = "uncertain";
  } catch {
    report.reason = input.signal?.aborted ? "cancelled" : deadline.signal.aborted ? "timeout" : "provider-error";
  } finally {
    clearTimeout(timeout);
    report.decisionMs = Date.now() - start;
    report.totalMs = report.decisionMs;
    if (input.signal?.aborted) { report.outcome = "cancelled"; report.reason = "cancelled"; }
  }
  return { accepted, raw, report };
}
