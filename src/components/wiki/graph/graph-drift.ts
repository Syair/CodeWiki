"use client";

import type { RefStatus } from "@/lib/drift/check";
import { readDriftRollup } from "@/lib/wiki/freshness/drift-client";

/**
 * The per-page drift sweep, keyed by slug — the one rollup read the sidebar
 * dots use too, so the overlay adds no second drift request.
 *
 * A failure is an empty map, not an error: the graph's drift layer degrades to
 * "no rings", and an exploration view has nothing useful to say about why the
 * rollup could not be computed.
 */
export async function fetchDriftMap(): Promise<Record<string, RefStatus>> {
  const result = await readDriftRollup();
  return result.ok ? result.data : {};
}
