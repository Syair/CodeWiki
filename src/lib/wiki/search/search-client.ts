/**
 * Browser transport for the reader's retrieval routes: the command palette's
 * title index (`/api/search-index`), its Feature map index (`/api/search-map`)
 * and prose search (`/api/search-body`), and
 * the Selection toolbar's Find related (`/api/find-related`).
 */

import {
  fetchJson,
  postJson,
  type ActionResult,
} from "@/lib/http/action-result";
import type { SearchBodyAnswer } from "./body-search";
import type { RelatedHit } from "./find-related";
import type { MapSearchIndex } from "./map-search";
import type { SearchIndexAnswer } from "./search-payload";

/**
 * The palette's corpus. `no-cache`, not `no-store`: both give a fresh corpus
 * on every open, but `no-store` skips the HTTP cache entirely, so the ETag the
 * route computes never gets used and every open re-downloads the whole index
 * (AUD-014). `no-cache` stores the response and revalidates, so an unchanged
 * corpus costs a 304.
 */
export function readSearchIndex(): Promise<ActionResult<SearchIndexAnswer>> {
  return fetchJson<SearchIndexAnswer>("/api/search-index", {
    cache: "no-cache",
  });
}

/**
 * The palette's Feature and State chart corpus (`/api/search-map`), fetched
 * beside the Page index and revalidated the same way.
 */
export function readMapSearchIndex(): Promise<ActionResult<MapSearchIndex>> {
  return fetchJson<MapSearchIndex>("/api/search-map", { cache: "no-cache" });
}

/** Prose matches for `query`; `no-cache` for the same 304 as the index. */
export function searchBodies(
  query: string,
  signal?: AbortSignal,
): Promise<ActionResult<SearchBodyAnswer>> {
  return fetchJson<SearchBodyAnswer>(
    `/api/search-body?q=${encodeURIComponent(query)}`,
    { cache: "no-cache", ...(signal ? { signal } : {}) },
  );
}

/** Read-only retrieval over the routing map for a selected passage. */
export function findRelated(query: string): Promise<ActionResult<{ related: RelatedHit[] }>> {
  return postJson<{ related: RelatedHit[] }>("/api/find-related", { query });
}
