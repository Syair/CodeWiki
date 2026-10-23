"use client";

import { getJson } from "@/lib/http/action-result";
import type { PageDriftSummary, RefStatus } from "@/lib/drift/check";

/**
 * The per-page drift sweep, keyed by slug — the same endpoint the sidebar dots
 * use, so the overlay adds no second drift path.
 *
 * A failure is an empty map, not an error: the graph's drift layer degrades to
 * "no rings", and an exploration view has nothing useful to say about why the
 * rollup could not be computed.
 */
export async function fetchDriftMap(): Promise<Record<string, RefStatus>> {
  // `no-cache`, so the route's ETag can answer 304 on an unchanged rollup.
  const result = await getJson<{ pages: PageDriftSummary[] }>("/api/drift?all=1", {
    cache: "no-cache",
  });
  if (!result.ok) return {};
  return Object.fromEntries(result.data.pages.map((p) => [p.slug, p.state]));
}
