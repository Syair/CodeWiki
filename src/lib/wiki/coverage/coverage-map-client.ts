/**
 * Browser transport for the Coverage map's drill-down (`/api/coverage-map`).
 */

import { getJson, type ActionResult } from "@/lib/http/action-result";
import type { CoverageMapView } from "./coverage-map";

/**
 * One level of the map. The node id is the whole request: its Parent is the
 * server's to derive. `snapshot` pins the read to the map the reader is
 * looking at.
 */
export function readCoverageMapLevel(
  input: { node: string; snapshot?: string | null },
  signal?: AbortSignal,
): Promise<ActionResult<CoverageMapView>> {
  const params = new URLSearchParams({ node: input.node });
  if (input.snapshot) params.set("snapshot", input.snapshot);
  return getJson<CoverageMapView>(
    `/api/coverage-map?${params}`,
    signal ? { signal } : {},
  );
}
