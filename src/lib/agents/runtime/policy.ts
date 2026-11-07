/**
 * The native runtime's limits, as one explicit, recordable value (COD-206).
 *
 * These were constants inside the DeepSeek adapter. A benchmark could not see
 * them, so an experiment that changed one could not say so. Now the runtime
 * reads them from here, the bench records them in every trace, and a treatment
 * that changes one shows up as a different policy rather than as noise.
 */

export type NativeRuntimePolicy = {
  /** Tool rounds before the final round that forbids tools (ADR-0042). */
  maxToolRounds: number;
  /** Requests one round may make: the first plus transient retries (COD-213). */
  roundAttempts: number;
  /** Pause before each transient retry, by retry index; the last repeats. */
  retryBackoffMs: readonly number[];
  /** The output-token ceiling asked of the provider on every request. */
  maxOutputTokens: number;
};

/** The frozen COD-205 baseline. Changing a value here changes the baseline. */
export const DEFAULT_RUNTIME_POLICY: Readonly<NativeRuntimePolicy> = Object.freeze({
  maxToolRounds: 24,
  roundAttempts: 3,
  retryBackoffMs: Object.freeze([250, 750]),
  maxOutputTokens: 64_000,
});

/** A policy with overrides applied, each clamped to a value the loop can run. */
export function resolveRuntimePolicy(
  overrides: Partial<NativeRuntimePolicy> = {},
): Readonly<NativeRuntimePolicy> {
  const whole = (value: number | undefined, fallback: number, min: number) =>
    value !== undefined && Number.isFinite(value) ? Math.max(min, Math.floor(value)) : fallback;
  const backoff = overrides.retryBackoffMs?.filter((ms) => Number.isFinite(ms) && ms >= 0);
  return Object.freeze({
    maxToolRounds: whole(overrides.maxToolRounds, DEFAULT_RUNTIME_POLICY.maxToolRounds, 0),
    roundAttempts: whole(overrides.roundAttempts, DEFAULT_RUNTIME_POLICY.roundAttempts, 1),
    retryBackoffMs: Object.freeze(
      backoff && backoff.length ? [...backoff] : [...DEFAULT_RUNTIME_POLICY.retryBackoffMs],
    ),
    maxOutputTokens: whole(overrides.maxOutputTokens, DEFAULT_RUNTIME_POLICY.maxOutputTokens, 1),
  });
}

/** The pause before retry number `retry` (0-based). */
export function backoffFor(policy: NativeRuntimePolicy, retry: number): number {
  const steps = policy.retryBackoffMs;
  return steps.length ? steps[Math.min(retry, steps.length - 1)] : 0;
}
