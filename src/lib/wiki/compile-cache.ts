import { createHash } from "node:crypto";
import { compilePage, type CompiledPage } from "./render";

/**
 * Process-level, content-keyed memo for {@link compilePage} (perf prototype,
 * COD-perf).
 *
 * The MDX compile (`compileMDX`, `compile-core.tsx`) is the dominant per-request
 * cost of the reader route and is a pure function of the page *source*. Keying
 * the cache by a hash of the source — never by time — keeps the freshness
 * contract ADR-0013/0019 warn about: an edited body hashes to a new key and
 * recompiles, so a stale body can never be served. This is why the corpus
 * loaders stay request-scoped (`wiki-index.ts`) while this one can safely
 * outlive the request.
 *
 * The cache holds the in-flight Promise so concurrent requests for the same
 * source compile once; a rejected compile is evicted so it is retried, never
 * cached. Bounded by insertion-order eviction (a page corpus is small, but an
 * unbounded map would be a slow leak across a long-lived server).
 */

const MAX_ENTRIES = 512;
const cache = new Map<string, Promise<CompiledPage>>();

function keyFor(source: string): string {
  return createHash("sha1").update(source).digest("hex");
}

export async function compilePageCached(source: string): Promise<CompiledPage> {
  const key = keyFor(source);
  const hit = cache.get(key);
  if (hit) {
    // Refresh recency: re-insert so the hottest pages survive eviction.
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }

  const pending = compilePage(source);
  cache.set(key, pending);
  pending.catch(() => {
    // Never cache a failed compile — the malformed-page view handles the throw,
    // and a later fix to the same source must be allowed to recompile.
    if (cache.get(key) === pending) cache.delete(key);
  });

  if (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return pending;
}

/** Test/diagnostic hook. */
export function _clearCompileCache(): void {
  cache.clear();
}
