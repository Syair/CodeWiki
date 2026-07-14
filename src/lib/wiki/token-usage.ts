/**
 * Per-run token accounting for the two agent-heavy sessions a user pays for:
 * **planning** (survey / outline / scouts / merge — the `runOutlinePipeline`
 * passes) and **generation** (the per-page `runBatch` fan-out). The app drives
 * the `claude` / `codex` CLI as a plain-text subprocess (ADR-0006) and invokes it
 * *without* `--output-format json`, so no real `usage` object ever reaches the
 * process — there is nothing exact to read back. These counts are therefore an
 * **estimate** from prompt + response text, not billed truth: good for "how much
 * did planning vs generation cost me, and roughly how big," not for invoicing.
 *
 * The estimate lives behind {@link estimateTokens} so it is the single place to
 * swap in a real tokenizer, or exact CLI `usage` once the adapter is upgraded to
 * a structured output format — the buckets and UI stay unchanged.
 *
 * Accounting is attached to the ephemeral per-project run state (`outline-state`),
 * so a total is scoped to the current run and resets when a new plan starts —
 * the same lifetime as every other field the progress/summary UI reads.
 */

/** Rough characters-per-token for mixed English + source. The public tokenizers
 *  (cl100k / o200k, close to Claude's) sit near 4 for prose; code skews denser,
 *  so this mildly *under*-counts code-heavy prompts. An estimate, labelled so. */
const AVG_CHARS_PER_TOKEN = 4;

/** Estimated token count of a text — `ceil(chars / 4)`, never negative. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / AVG_CHARS_PER_TOKEN);
}

/** One session's running tally: how many agent calls and their token split. */
export type TokenBucket = {
  /** Agent invocations counted (includes validation retries — each spends tokens). */
  calls: number;
  /** Estimated prompt (input) tokens sent. */
  promptTokens: number;
  /** Estimated response (output) tokens received. */
  outputTokens: number;
};

/** Both sessions the user asked to see, tallied independently. */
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

/** prompt + output — the headline number for a bucket. */
export function bucketTotal(b: TokenBucket): number {
  return b.promptTokens + b.outputTokens;
}

/**
 * Fold one agent call's estimated prompt + output tokens into a bucket, in place.
 * Mutating the live state bucket (rather than patching) keeps this cheap on the
 * hot path; the UI reads the whole state each poll, so it still sees every add.
 */
export function recordCall(
  bucket: TokenBucket,
  call: { prompt: string; output: string },
): void {
  bucket.calls += 1;
  bucket.promptTokens += estimateTokens(call.prompt);
  bucket.outputTokens += estimateTokens(call.output);
}
