"use client";

import { StandardConsolidateView } from "./consolidate/standard-workflow";
import { RefreshAreasView } from "./consolidate/refresh-areas-workflow";
import type { ConsolidateMode } from "@/lib/wiki/page/page-url";

/**
 * The one gated structural surface (ADR-0015, ADR-0030). It presents two deep
 * workflow Modules — Standard Consolidation and Refresh Areas — and its only
 * job is choosing between them (COD-202).
 *
 * Deliberately one route and one entry point: Refresh Areas is reached
 * from inside Consolidation, not beside it, so every structural write keeps
 * passing the same review gate. The isolation below the selector is internal.
 */
export function ConsolidateView({
  initialMode = "standard",
}: {
  initialMode?: ConsolidateMode;
}) {
  if (initialMode === "refresh-areas") return <RefreshAreasView />;
  return <StandardConsolidateView />;
}
