import type { ImpactDecision, ImpactSignals } from "./hint-schema";

/** Also usable before making a call. Only explicit knowledge can justify skipping a query. */
export function selectImpactStrategy(
  requested: ImpactDecision["requested"], signals: ImpactSignals = {}, remainingMs?: number,
): ImpactDecision {
  const choose = (selected: ImpactDecision["selected"], reason: ImpactDecision["reason"]) =>
    ({ requested, selected, reason });
  if (requested === "hint") return choose("hint", "explicit-hint");
  if (signals.intent === "architecture-review") return choose("full", "architecture-review");
  if (signals.scope === "local" && signals.risk === "low" && signals.consumers === "known") {
    return choose("independent", "known-local");
  }
  if (signals.evidence === "unavailable" || signals.evidence === "stale") {
    return choose("source-fallback", signals.evidence);
  }
  // Advisory only. Explicit hint requests keep the caller's actual deadline.
  if (remainingMs !== undefined && remainingMs < 100) return choose("source-fallback", "budget");
  if (signals.risk === "event") return choose("hint", "event");
  if (signals.consumers === "many") return choose("hint", "fan-out");
  if (signals.risk === "http" || signals.risk === "export") return choose("hint", "contract");
  if (!signals.risk || signals.risk === "unknown") return choose("hint", "unknown-risk");
  return choose("hint", signals.scope === "shared" ? "shared" : "unknown-scope");
}
