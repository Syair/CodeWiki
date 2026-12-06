/**
 * The bounded worker pool every fan-out in this codebase uses: N workers
 * claiming the next index synchronously, results written into a pre-sized
 * array so completion order never leaks into the output. Getting that claim
 * wrong is how a pool silently exceeds its cap, so there is exactly one.
 */

type MapBoundedOptions = {
  /**
   * Stop *launching* work when aborted. Calls already in flight are awaited —
   * this bounds new work, it does not cancel running work, and it never
   * rejects. Slots the signal skipped stay `undefined` in the result, so a
   * caller that aborts must expect a sparse array.
   */
  signal?: AbortSignal;
  /**
   * What a rejection from `fn` does to the rest of the run:
   *   - `first` (default): the call rejects with it at once, as `Promise.all`
   *     does. Work other workers already claimed still runs, unawaited, and
   *     no worker claims anything after its own rejection.
   *   - `all`: every item runs and settles first, then the call rejects with
   *     the rejection of the *lowest-index* failed item, so which error
   *     surfaces never depends on completion order. For a caller that must
   *     leave no orphaned work behind (a batch whose items report progress or
   *     hold resources) before it surfaces a failure.
   * A caller that must survive one bad item catches inside `fn` instead and
   * encodes the failure in its result type.
   */
  settle?: "first" | "all";
};

/** Stop awaiting an in-flight operation. The operation still owns its cleanup. */
export function awaitWithAbort<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation;
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    void operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

/**
 * Map `items` through `fn` with at most `limit` calls in flight, preserving
 * input order in the result. A `limit` below one (or NaN) runs one at a
 * time: a pool that silently started no worker would return an array of
 * holes.
 *
 * The claim (`next++`) is synchronous and precedes the `await`, so neither
 * concurrency nor a delayed completion can exceed `limit`.
 */
export async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  opts: MapBoundedOptions = {},
): Promise<R[]> {
  const out = new Array<R>(items.length);
  const failures: { index: number; error: unknown }[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      if (opts.signal?.aborted) return;
      const index = next++;
      if (index >= items.length) return;
      if (opts.settle !== "all") {
        out[index] = await fn(items[index], index);
        continue;
      }
      try {
        out[index] = await fn(items[index], index);
      } catch (error) {
        failures.push({ index, error });
      }
    }
  };
  const width = Number.isNaN(limit) ? 1 : Math.max(1, Math.floor(limit));
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker));
  if (failures.length > 0) {
    throw failures.reduce((low, failure) => (failure.index < low.index ? failure : low)).error;
  }
  return out;
}
