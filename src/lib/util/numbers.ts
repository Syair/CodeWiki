/** Clamp integer input to [1, max]; non-integers use the caller's fallback. */
export function boundedInteger(value: unknown, fallback: number, max: number): number {
  return typeof value === "number" && Number.isInteger(value)
    ? Math.max(1, Math.min(max, value))
    : fallback;
}

/** Floor finite input and enforce its minimum; absent/non-finite input uses fallback. */
export function wholeOrDefault(value: number | undefined, fallback: number, min: number): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(min, Math.floor(value)) : fallback;
}
