/**
 * Commit several already-prepared Wiki mutations under one strict lock and
 * publish the routing map once. Expensive Agent work and validation happen
 * before this seam; only the short disk-publication tail is serialized.
 */

import { withExpandLock } from "./expand-lock";
import { writeRoutingMap } from "./routing-map";

export type WikiBatchMutation<T> = () => Promise<{
  /** Whether this mutation changed a page and dirtied the routing map. */
  changed: boolean;
  value: T;
}>;

export type WikiBatchMutationResult<T> =
  | { ok: true; value: T; changed: boolean }
  | { ok: false; error: unknown };

export type WikiBatchCommitResult<T> =
  | { ok: false; reason: "busy" }
  | { ok: true; results: WikiBatchMutationResult<T>[] };

/**
 * Each mutation is isolated so one failed Page does not prevent valid siblings
 * from publishing. The final map covers every successful write. Map publication
 * keeps the existing generation/refresh failure policy: page files are the
 * source of truth, so a cache-write failure does not turn successful authored
 * work into a failed batch; the next structural write can rebuild it.
 */
export async function commitWikiBatch<T>(
  wikiDir: string,
  mutations: readonly WikiBatchMutation<T>[],
): Promise<WikiBatchCommitResult<T>> {
  if (mutations.length === 0) return { ok: true, results: [] };

  const locked = await withExpandLock(wikiDir, async () => {
    const results: WikiBatchMutationResult<T>[] = [];
    let changed = false;
    for (const mutate of mutations) {
      try {
        const result = await mutate();
        changed ||= result.changed;
        results.push({ ok: true, value: result.value, changed: result.changed });
      } catch (error) {
        results.push({ ok: false, error });
      }
    }
    if (changed) await writeRoutingMap(wikiDir).catch(() => {});
    return results;
  });

  return locked.ok ? { ok: true, results: locked.value } : locked;
}

export type CommitWikiBatch = typeof commitWikiBatch;
