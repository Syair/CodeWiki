import type { FreshnessVerdict, RepairAction } from "@/lib/wiki/freshness/freshness-verdict";
import { DEFAULT_FRESHNESS_THRESHOLDS } from "@/lib/wiki/placement/policy";
import { freshnessVerdict } from "@/lib/wiki/freshness/freshness-verdict";
import { UNPLACED } from "@/lib/wiki/placement/placement-summary";
import type { CheckoutRemedy } from "@/lib/wiki/placement/placement-summary";

/**
 * A Freshness verdict carrying exactly the permissions a case states, built on
 * a real verdict so every other field is one the dialog could meet.
 */
export function stubVerdict(permits: {
  recommended?: RepairAction | null;
  alternates?: RepairAction[];
  humanOnly?: RepairAction[];
  remedy?: CheckoutRemedy | null;
  wrongRepository?: boolean;
  reason?: string;
}): FreshnessVerdict {
  const base = freshnessVerdict(
    { drift: "fresh", lag: { kind: "known", commits: 0, spanMs: 0, anchoredAt: 1 }, refs: [], placement: UNPLACED },
    DEFAULT_FRESHNESS_THRESHOLDS,
  );
  return {
    ...base,
    recommended: permits.recommended ?? null,
    alternates: permits.alternates ?? [],
    humanOnly: permits.humanOnly ?? [],
    remedy: permits.remedy ?? null,
    wrongRepository: permits.wrongRepository ?? false,
    ...(permits.reason ? { reason: permits.reason } : {}),
  };
}
