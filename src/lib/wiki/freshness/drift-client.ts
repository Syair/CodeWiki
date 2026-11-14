/**
 * Browser transport for the wiki-wide Drift rollup (`/api/drift?all=1`, "Check
 * all", ADR-0002): every Page's freshness keyed by slug.
 *
 * The one client reader of the rollup, behind the Sidebar's freshness dots.
 * Concurrent reads share one request; `no-cache` lets the route's ETag answer
 * a later, unchanged read with a 304.
 */

import type { DriftRollupAnswer, RefStatus } from "@/lib/drift/check";
import { fetchJson, sharedRead, type ActionResult } from "@/lib/http/action-result";

type DriftRollup = Record<string, RefStatus>;

const readRollup = sharedRead(
  async (): Promise<ActionResult<DriftRollup>> => {
    const result = await fetchJson<DriftRollupAnswer>("/api/drift?all=1", {
      cache: "no-cache",
    });
    if (!result.ok) return result;
    return {
      ok: true,
      data: Object.fromEntries(result.data.pages.map((p) => [p.slug, p.state])),
    };
  },
);

export function readDriftRollup(): Promise<ActionResult<DriftRollup>> {
  return readRollup();
}
