import { describe, expect, it, vi } from "vitest";
import { LruMap, memoAsync, VersionedCache } from "./memo";

describe("LruMap", () => {
  it("keeps at most max entries, evicting the least recently used", () => {
    const lru = new LruMap<string, number>(2);
    lru.set("a", 1).set("b", 2);
    expect(lru.get("a")).toBe(1); // a is now the most recent
    lru.set("c", 3);
    expect([...lru.keys()]).toEqual(["a", "c"]);
    expect(lru.size).toBe(2);
  });

  it("re-setting a key refreshes it without growing the map", () => {
    const lru = new LruMap<string, number>(2);
    lru.set("a", 1).set("b", 2).set("a", 10).set("c", 3);
    expect([...lru.entries()]).toEqual([
      ["a", 10],
      ["c", 3],
    ]);
  });

  it("does not count has, a miss, or iteration as a use", () => {
    const lru = new LruMap<string, number>(2);
    lru.set("a", 1).set("b", 2);
    expect(lru.has("a")).toBe(true);
    expect(lru.get("missing")).toBeUndefined();
    lru.set("c", 3);
    expect([...lru.keys()]).toEqual(["b", "c"]);
  });
});

describe("memoAsync", () => {
  it("shares one in-flight load between concurrent callers and serves it after", async () => {
    const cache = new Map<string, Promise<number>>();
    const load = vi.fn(async () => 7);
    const [a, b] = await Promise.all([memoAsync(cache, "k", load), memoAsync(cache, "k", load)]);
    expect([a, b]).toEqual([7, 7]);
    await expect(memoAsync(cache, "k", load)).resolves.toBe(7);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("evicts a rejected load so the next call retries", async () => {
    const cache = new Map<string, Promise<number>>();
    const load = vi
      .fn<() => Promise<number>>()
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce(3);
    await expect(memoAsync(cache, "k", load)).rejects.toThrow("transient");
    expect(cache.has("k")).toBe(false);
    await expect(memoAsync(cache, "k", load)).resolves.toBe(3);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("evicts a resolved value its caller says is no answer, and keeps the rest", async () => {
    const cache = new Map<string, Promise<number>>();
    const evict = (value: number) => value < 0;
    const load = vi.fn<() => Promise<number>>().mockResolvedValueOnce(-1).mockResolvedValueOnce(4);
    await expect(memoAsync(cache, "k", load, { evict })).resolves.toBe(-1);
    expect(cache.has("k")).toBe(false);
    await expect(memoAsync(cache, "k", load, { evict })).resolves.toBe(4);
    await expect(memoAsync(cache, "k", load, { evict })).resolves.toBe(4);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("never evicts a newer entry when an older rejected load settles", async () => {
    const cache = new Map<string, Promise<number>>();
    let reject!: (error: Error) => void;
    const first = memoAsync(cache, "k", () => new Promise<number>((_, r) => (reject = r)));
    const replacement = Promise.resolve(9);
    cache.set("k", replacement);
    reject(new Error("late"));
    await expect(first).rejects.toThrow("late");
    expect(cache.get("k")).toBe(replacement);
  });

  it("stays bounded through an LruMap", async () => {
    const cache = new LruMap<number, Promise<number>>(3);
    for (let i = 0; i < 10; i += 1) await memoAsync(cache, i, async () => i);
    expect([...cache.keys()]).toEqual([7, 8, 9]);
  });
});

describe("VersionedCache", () => {
  it("serves a target's value while its version holds and rebuilds when it moves", async () => {
    const cache = new VersionedCache<string>(4);
    const build = vi.fn(async () => "built");
    await expect(cache.load("/wiki", "v1", build)).resolves.toBe("built");
    await expect(cache.load("/wiki", "v1", build)).resolves.toBe("built");
    expect(build).toHaveBeenCalledTimes(1);
    await cache.load("/wiki", "v2", build);
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("shares a build only between callers that observed the same version", async () => {
    const cache = new VersionedCache<string>(4);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const build = vi.fn(async () => {
      await gate;
      return "value";
    });
    const a = cache.load("/wiki", "v1", build);
    const b = cache.load("/wiki", "v1", build);
    const c = cache.load("/wiki", "v2", build);
    release();
    await Promise.all([a, b, c]);
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("retains a value under the version its build reports", async () => {
    const cache = new VersionedCache<{ version: string }>(4);
    const build = vi.fn(async () => ({ version: "v2" }));
    await cache.load("/wiki", "v1", build, (value) => value.version);
    await cache.load("/wiki", "v2", build, (value) => value.version);
    expect(build).toHaveBeenCalledTimes(1);
  });

  it("does not cache a failed build", async () => {
    const cache = new VersionedCache<string>(4);
    const build = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("read failed"))
      .mockResolvedValueOnce("ok");
    await expect(cache.load("/wiki", "v1", build)).rejects.toThrow("read failed");
    await expect(cache.load("/wiki", "v1", build)).resolves.toBe("ok");
  });

  it("keeps at most maxTargets targets", async () => {
    const cache = new VersionedCache<string>(1);
    const build = vi.fn(async () => "value");
    await cache.load("/a", "v", build);
    await cache.load("/b", "v", build);
    await cache.load("/a", "v", build);
    expect(build).toHaveBeenCalledTimes(3);
  });
});
