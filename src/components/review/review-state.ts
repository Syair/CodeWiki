/**
 * Client-side state shapes the workbench's columns share. Nothing here is
 * persisted: a reload starts a new Review (ADR-0072 "State").
 */

import type { CitationStatus, ReviewAnswer, ReviewExplanation } from "@/lib/review/wire";

export type ExplanationState = { status: "running" } | ReviewExplanation;

export type FollowUp = { key: number; question: string; answer: ReviewAnswer | null; error: string | null };

/** A citation status in the ADR's words; it says the code changed, never that the Page is wrong. */
export function statusLabel(status: CitationStatus): { text: string; tone: "changed" | "quiet" | "unknown" } {
  const parts = [status.changedBeforeComparison ? "changed before the comparison" : "", status.changedByChange ? "changed by this change" : ""].filter(Boolean);
  if (parts.length) return { text: parts.join(" · "), tone: "changed" };
  if (status.unknown) return { text: `unknown: ${status.unknown}`, tone: "unknown" };
  return { text: "unchanged", tone: "quiet" };
}
