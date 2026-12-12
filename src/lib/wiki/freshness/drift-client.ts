/**
 * Browser transport for the wiki-wide Drift rollup (`/api/drift?all=1`, "Check
 * all"): every Page's freshness keyed by slug.
 *
 * The one client reader of the rollup, behind the Sidebar's freshness dots.
 * Concurrent reads share one request; `no-cache` lets the route's ETag answer
 * a later, unchanged read with a 304.
 */

import type { DriftRollupAnswer, RefStatus } from "@/lib/drift/check";
import { fetchJson, type ActionResult } from "@/lib/http/action-result";

type DriftRollup = Record<string, RefStatus>;

async function readRollup(): Promise<ActionResult<DriftRollup>> {
  const result = await fetchJson<DriftRollupAnswer>("/api/drift?all=1", { cache: "no-cache" });
  if (!result.ok) return result;
  return {
    ok: true,
    data: Object.fromEntries(result.data.pages.map((p) => [p.slug, p.state])),
  };
}

const inFlight = new Map<string, ReturnType<typeof readRollup>>();

export function readDriftRollup(revision = ""): Promise<ActionResult<DriftRollup>> {
  const prior = inFlight.get(revision);
  if (prior) return prior;
  const pending = readRollup().finally(() => inFlight.delete(revision));
  inFlight.set(revision, pending);
  return pending;
}
