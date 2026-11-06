/**
 * Browser transport for the wiki-wide Drift rollup (`/api/drift?all=1`, "Check
 * all", ADR-0002): every Page's freshness keyed by slug.
 *
 * The one client reader of the rollup. Its readers — the Sidebar's freshness
 * dots and the Graph's drift rings — mount together on `/wiki/graph`, so
 * concurrent reads share one request; `no-cache` lets the route's ETag answer
 * a later, unchanged read with a 304.
 */

import type { PageDriftSummary, RefStatus } from "@/lib/drift/check";
import { fetchJson, sharedRead, type ActionResult } from "@/lib/http/action-result";

export type DriftRollup = Record<string, RefStatus>;

const readRollup = sharedRead(
  async (): Promise<ActionResult<DriftRollup>> => {
    const result = await fetchJson<{ pages: PageDriftSummary[] }>("/api/drift?all=1", {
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
