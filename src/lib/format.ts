/**
 * Counts, ratios, durations and token figures as people read them, shared by
 * the app and the headless CLI. Pure and import-free, so a client component
 * and a CLI report format the same figure the same way.
 */

/** `singular` or its plural for `n`; `many` when the plural is not `singular + "s"`. */
export function plural(n: number, singular: string, many = `${singular}s`): string {
  return n === 1 ? singular : many;
}

/** `n` with its noun: "1 Page", "3 Pages". */
export function formatCount(n: number, singular: string, many?: string): string {
  return `${n} ${plural(n, singular, many)}`;
}

/** `part` of `total` as a whole percentage; "0%" of nothing. */
export function pct(part: number, total: number): string {
  return total === 0 ? "0%" : percent(part / total);
}

/** A 0..1 ratio as a whole percentage. */
export function percent(ratio: number): string {
  return `${Math.round(ratio * 100)}%`;
}

/** Milliseconds from an ISO timestamp to `now`; 0 for a missing or unreadable one. */
export function ageMs(timestamp: string | null | undefined, now: number): number {
  if (!timestamp) return 0;
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? Math.max(0, now - parsed) : 0;
}

/** How long something ran: "420ms", "42s", "3m 5s", "1h 12m". */
export function formatDuration(durationMs: number): string {
  if (durationMs < 1_000) return `${Math.max(0, Math.round(durationMs))}ms`;
  const totalSeconds = Math.max(0, Math.floor(durationMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

/** How long ago, coarsely: "42s", "3m", "1h 12m". */
export function formatAge(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(durationMs / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** A token count compactly: "950", "12.3k", "120k", "1.2M". */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}
