/**
 * The bounded worker pool every fan-out in this codebase had hand-rolled.
 *
 * Five copies existed (drift check's per-Reference and per-Page sweeps, the
 * repair corpus read, and the repository tools' scope and search scans), each
 * the same shape: N workers claiming the next index synchronously, results
 * written into a pre-sized array so completion order never leaks into the
 * output. Getting that claim wrong is how a pool silently exceeds its cap, so
 * it is worth having exactly one.
 */

export type MapBoundedOptions = {
  /**
   * Stop *launching* work when aborted. Calls already in flight are awaited —
   * this bounds new work, it does not cancel running work, and it never
   * rejects. Slots the signal skipped stay `undefined` in the result, so a
   * caller that aborts must expect a sparse array.
   */
  signal?: AbortSignal;
};

/**
 * Map `items` through `fn` with at most `limit` calls in flight, preserving
 * input order in the result.
 *
 * The claim (`next++`) is synchronous and precedes the `await`, so neither
 * concurrency nor a delayed completion can exceed `limit`. A rejection from
 * `fn` rejects the whole call once its sibling workers settle, exactly as
 * `Promise.all` does — callers that must survive one bad item (the repair
 * corpus read, the source scan) catch inside `fn` and encode the failure in
 * their result type.
 */
export async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  opts: MapBoundedOptions = {},
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      if (opts.signal?.aborted) return;
      const index = next++;
      if (index >= items.length) return;
      out[index] = await fn(items[index], index);
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(0, Math.min(limit, items.length)) }, worker),
  );
  return out;
}
