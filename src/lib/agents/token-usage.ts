/**
 * Per-run token accounting for the two Agent-heavy sessions a user pays for:
 * planning and page generation. CLI Agents run as plain-text subprocesses, so
 * their counts are estimated from prompt + response text. API Agents can attach
 * provider usage, which is recorded exactly. Mixed runs retain that distinction
 * for the UI.
 *
 * Accounting is attached to the ephemeral per-project run state, so a total is
 * scoped to the current run and resets when a new plan starts.
 */

/**
 * The one conservative mixed-text rate used wherever a character budget is
 * translated to a token budget (Planning's Scout budgets, EvidencePacks) or a
 * CLI Agent's tokens are estimated. Source paths and prose are budgeted at
 * four characters per token rather than relying on a provider tokenizer that
 * differs between Agent adapters.
 */
export const CHARS_PER_TOKEN = 4;

/** Estimated token count of text: ceil(chars / 4), never negative. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/** One session's running tally: how many Agent calls and their token split. */
export type TokenBucket = {
  /** Agent invocations counted, including validation retries. */
  calls: number;
  /** Prompt (input) tokens sent: exact when the provider reports them. */
  promptTokens: number;
  /** Response (output) tokens received: exact when reported. */
  outputTokens: number;
  /** Calls backed by provider-reported counts. Omitted for legacy snapshots. */
  measuredCalls?: number;
};

/** Both sessions, tallied independently. */
export type TokenUsage = {
  planning: TokenBucket;
  generation: TokenBucket;
};

export function emptyBucket(): TokenBucket {
  return { calls: 0, promptTokens: 0, outputTokens: 0 };
}

export function emptyUsage(): TokenUsage {
  return { planning: emptyBucket(), generation: emptyBucket() };
}

/** Prompt + output: the headline number for a bucket. */
export function bucketTotal(b: TokenBucket): number {
  return b.promptTokens + b.outputTokens;
}

/** Fold one Agent call's exact or estimated usage into a bucket, in place. */
export function recordCall(
  bucket: TokenBucket,
  call: {
    prompt: string;
    output: string;
    usage?: { inputTokens: number; outputTokens: number };
  },
): void {
  bucket.calls += 1;
  if (call.usage) {
    bucket.promptTokens += call.usage.inputTokens;
    bucket.outputTokens += call.usage.outputTokens;
    bucket.measuredCalls = (bucket.measuredCalls ?? 0) + 1;
  } else {
    bucket.promptTokens += estimateTokens(call.prompt);
    bucket.outputTokens += estimateTokens(call.output);
  }
}
