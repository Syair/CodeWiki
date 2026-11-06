/**
 * The statistics every bench report shares: one percentile rule, one mean,
 * and one way to price provider usage. Pure functions only.
 */

/**
 * Nearest-rank percentile: the value at `floor(p · n)` of the sorted sample,
 * clamped to the last index so `p = 1` stays in range; NaN for no values.
 *
 * No interpolation. With n = 5 an interpolated median would report a latency
 * no run actually had, and the whole point of these numbers is that a reader
 * can go find the trial they came from. For an even n the median is the upper
 * of the two middle values, as COD-208 reported it.
 */
export function percentile(values: readonly number[], p: number): number {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
}

/** The arithmetic mean; NaN for no values. */
export function mean(values: readonly number[]): number {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : NaN;
}

/** Provider list prices, USD per million tokens. */
export type TokenPrice = { cacheHit: number; cacheMiss: number; output: number };

/**
 * List prices by model. `deepseek-v4-flash` is DeepSeek's peak price
 * (api-docs.deepseek.com/quick_start/pricing, read 2026-10-07), the price
 * COD-208 and COD-214 costed their arms with, so the two studies' costs
 * compare.
 */
export const TOKEN_PRICES: Readonly<Record<string, Readonly<TokenPrice>>> = Object.freeze({
  "deepseek-v4-flash": Object.freeze({ cacheHit: 0.006, cacheMiss: 0.3, output: 1.2 }),
});

export type PricedUsage = { inputTokens: number; outputTokens: number; cachedInputTokens?: number };

/** What one usage record cost, in USD: cached input at the hit price, the rest at the miss price. */
export function costOf(usage: PricedUsage, price: TokenPrice): number {
  const cached = usage.cachedInputTokens ?? 0;
  return ((usage.inputTokens - cached) * price.cacheMiss + cached * price.cacheHit + usage.outputTokens * price.output) / 1e6;
}
