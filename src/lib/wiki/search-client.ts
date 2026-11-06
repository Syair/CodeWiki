/**
 * Browser transport for the reader's retrieval routes: the command palette's
 * title index (`/api/search-index`) and prose search (`/api/search-body`), and
 * the Selection toolbar's Find related (`/api/find-related`, ADR-0014).
 */

import {
  fetchJson,
  postJson,
  type ActionResult,
} from "@/lib/http/action-result";
import type { BodyHit } from "./body-search";
import type { RelatedHit } from "./find-related";
import type { SearchIndexPayload } from "./search-payload";

/**
 * The palette's corpus. `no-cache`, not `no-store`: both give a fresh corpus
 * on every open, but `no-store` skips the HTTP cache entirely, so the ETag the
 * route computes never gets used and every open re-downloads the whole index
 * (AUD-014). `no-cache` stores the response and revalidates, so an unchanged
 * corpus costs a 304.
 */
export function readSearchIndex(): Promise<ActionResult<{ index: SearchIndexPayload }>> {
  return fetchJson<{ index: SearchIndexPayload }>("/api/search-index", {
    cache: "no-cache",
  });
}

/** Prose matches for `query`; `no-cache` for the same 304 as the index. */
export function searchBodies(
  query: string,
  signal?: AbortSignal,
): Promise<ActionResult<{ hits: BodyHit[] }>> {
  return fetchJson<{ hits: BodyHit[] }>(
    `/api/search-body?q=${encodeURIComponent(query)}`,
    { cache: "no-cache", ...(signal ? { signal } : {}) },
  );
}

/** Read-only retrieval over the routing map for a selected passage. */
export function findRelated(query: string): Promise<ActionResult<{ related: RelatedHit[] }>> {
  return postJson<{ related: RelatedHit[] }>("/api/find-related", { query });
}
