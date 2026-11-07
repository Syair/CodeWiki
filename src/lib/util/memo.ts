/**
 * The bounded process caches every derived read in this codebase uses: a
 * page compile, a frontmatter parse, a symbol index, a search index, an
 * import graph. Each is keyed by an identity of its inputs (a content hash,
 * a corpus fingerprint), never by time, so a hit can never be stale; the
 * cache only has to stay bounded across a long-lived server and keep the
 * hottest entries.
 */

/**
 * A `Map` holding at most `max` entries, evicting the least recently used.
 * A `get` hit refreshes recency and a `set` inserts as most recent, so the
 * hottest keys survive. `has` and iteration do not count as a use.
 */
export class LruMap<K, V> extends Map<K, V> {
  constructor(readonly max: number) {
    super();
  }

  override get(key: K): V | undefined {
    if (!super.has(key)) return undefined;
    const value = super.get(key) as V;
    super.delete(key);
    super.set(key, value);
    return value;
  }

  override set(key: K, value: V): this {
    super.delete(key);
    super.set(key, value);
    while (this.size > this.max) {
      const oldest = this.keys().next();
      if (oldest.done) break;
      this.delete(oldest.value);
    }
    return this;
  }
}

/**
 * Memoize an async `load` under `key`. Concurrent callers share the one
 * in-flight promise, and a rejected promise is evicted (only while it is still
 * the cached entry) so the next call retries: a failure is a property of the
 * attempt (a missing WASM, a transient read error), never of the key. A load
 * that answers rather than throws can say the same of a resolved value with
 * `evict` (a git timeout returned as an answer).
 *
 * Bounded and recency-ordered when `cache` is an {@link LruMap}.
 */
export function memoAsync<K, V>(
  cache: Map<K, Promise<V>>,
  key: K,
  load: () => Promise<V>,
  options: { evict?: (value: V) => boolean } = {},
): Promise<V> {
  const hit = cache.get(key);
  if (hit) return hit;
  const pending = load();
  cache.set(key, pending);
  const drop = () => {
    if (cache.get(key) === pending) cache.delete(key);
  };
  pending.then((value) => {
    if (options.evict?.(value)) drop();
  }, drop);
  return pending;
}

/**
 * One cached value per target (a wiki dir), valid for one `version` of its
 * inputs (a corpus fingerprint), with concurrent builds of the same version
 * shared. Only callers that observed the same version share a build, so a
 * reader that has already seen a newer corpus never attaches to an older
 * snapshot's. A failed build is not cached: it is not a property of the
 * version, and the next call retries.
 */
export class VersionedCache<V> {
  private readonly values: LruMap<string, { version: string; value: V }>;
  private readonly inFlight = new Map<string, Promise<V>>();

  constructor(maxTargets: number) {
    this.values = new LruMap(maxTargets);
  }

  /**
   * The cached value for `target` at `version`, else the shared build of it.
   * `build` may report the version its value actually describes (a build that
   * re-read a newer corpus); the value is retained under that one.
   */
  load(
    target: string,
    version: string,
    build: () => Promise<V>,
    versionOf: (value: V) => string = () => version,
  ): Promise<V> {
    const hit = this.values.get(target);
    if (hit?.version === version) return Promise.resolve(hit.value);

    const flightKey = `${target}\0${version}`;
    const pending = this.inFlight.get(flightKey);
    if (pending) return pending;
    const run = build().then((value) => {
      this.values.set(target, { version: versionOf(value), value });
      return value;
    });
    this.inFlight.set(flightKey, run);
    void run
      .finally(() => {
        if (this.inFlight.get(flightKey) === run) this.inFlight.delete(flightKey);
      })
      .catch(() => {});
    return run;
  }

  clear(): void {
    this.values.clear();
    this.inFlight.clear();
  }
}
