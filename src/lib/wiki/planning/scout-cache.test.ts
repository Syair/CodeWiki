import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, writeFile, rm, readdir, readFile, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import {
  hashSliceFiles,
  HashSliceFilesError,
  computeScoutCacheKey,
  computeScoutEvidenceHash,
  readScoutCache,
  _setScoutCachePruneHookForTests,
  SCOUT_CACHE_VERSION,
  writeScoutCache,
} from "./scout-cache";
import { withScoutCache, proposeSliceScout } from "./scout-run";
import type { ScoutResult } from "./scout-schema";
import { scratchDir } from "@/test/scratch-dir";
import { scoutContextDecisionsDir } from "@/lib/wiki/store/layout";
import { type PlanningSlice } from "./planning-slices";
import {
  MAX_NEARBY_PAGES,
  MAX_SCOUT_CACHE_CHARS,
  MAX_SCOUT_PAGE_FIELD_CHARS,
} from "./planning-contract";

const slice = (over: Partial<PlanningSlice> = {}): PlanningSlice => ({
  id: "area:auth",
  kind: "area",
  seedGaps: ["src/auth/login.ts"],
  contextFiles: ["src/shared/session.ts"],
  edges: [],
  areaIds: ["auth"],
  areaTitles: ["Auth"],
  areaContext: [
    {
      id: "auth",
      title: "Auth",
      type: "overview",
      role: "area",
      parent: null,
      purpose: "Authentication area",
    },
  ],
  nearbyPages: [],
  priority: { uniqueGaps: 1, degree: 5, areaCount: 1 },
  ...over,
});

const result = (over: Partial<ScoutResult> = {}): ScoutResult => ({
  sliceId: "area:auth",
  kind: "area",
  areaIds: ["auth"],
  areaTitles: ["Auth"],
  nearbyPages: [],
  evidenceHash: "evidence-auth",
  candidates: [],
  handoffs: [],
  ...over,
});

let dir: string;
beforeEach(async () => {
  dir = await scratchDir("scout-cache-");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("hashSliceFiles", () => {
  it("hashes each file, dedups paths, and marks unreadable files", async () => {
    const src = new Map([
      ["a.ts", "export const a = 1;"],
      ["b.ts", "export const b = 2;"],
    ]);
    const read = async (p: string) => {
      const v = src.get(p);
      if (v === undefined) {
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      }
      return v;
    };
    const hashes = await hashSliceFiles(["a.ts", "a.ts", "b.ts", "gone.ts"], read);

    expect(Object.keys(hashes).sort()).toEqual(["a.ts", "b.ts", "gone.ts"]);
    expect(hashes["a.ts"]).toMatch(/^[0-9a-f]{16}$/);
    expect(hashes["a.ts"]).not.toBe(hashes["b.ts"]);
    expect(hashes["gone.ts"]).toBe("∅");
  });

  it("treats ENOTDIR as a missing path", async () => {
    const hashes = await hashSliceFiles(["gone.ts"], async () => {
      throw Object.assign(new Error("not a directory"), { code: "ENOTDIR" });
    });

    expect(hashes).toEqual({ "gone.ts": "∅" });
  });

  it("keeps a deterministic exact-width gate for hundreds of unique paths", async () => {
    const uniquePaths = Array.from({ length: 257 }, (_, index) => `file-${index}.ts`);
    const files = [...uniquePaths.slice().reverse(), ...uniquePaths.slice(0, 17)];
    const concurrency = 7;
    const starts: string[] = [];
    const calls = new Map<string, number>();
    const pending: Array<() => void> = [];
    let active = 0;
    let peak = 0;

    const read = (path: string) => {
      starts.push(path);
      calls.set(path, (calls.get(path) ?? 0) + 1);
      active++;
      peak = Math.max(peak, active);
      return new Promise<string>((resolve) => {
        pending.push(() => {
          active--;
          resolve(`contents for ${path}`);
        });
      });
    };

    const hashing = hashSliceFiles(files, read, { concurrency });
    // Worker startup is synchronous through the first gated read, so this
    // assertion does not need a timer or a race-prone polling delay.
    expect(starts).toHaveLength(concurrency);

    while (starts.length < uniquePaths.length) {
      const batch = pending.splice(0);
      expect(batch.length).toBeGreaterThan(0);
      batch.forEach((release) => release());
      await new Promise((resolve) => setImmediate(resolve));
    }
    while (pending.length > 0) {
      pending.splice(0).forEach((release) => release());
      await new Promise((resolve) => setImmediate(resolve));
    }

    const hashes = await hashing;
    expect(peak).toBe(concurrency);
    expect(starts).toHaveLength(uniquePaths.length);
    expect(new Set(starts)).toEqual(new Set(uniquePaths));
    expect([...calls.values()].every((count) => count === 1)).toBe(true);
    expect(Object.keys(hashes)).toEqual(uniquePaths.slice().sort());
  });

  it("surfaces operational errors after every unique read settles", async () => {
    const files = ["ok.ts", "gone.ts", "locked.ts", "busy.ts", "ok.ts"];
    const calls = new Map<string, number>();
    const settled = new Set<string>();
    const read = async (path: string) => {
      calls.set(path, (calls.get(path) ?? 0) + 1);
      try {
        await Promise.resolve();
        if (path === "gone.ts") {
          throw Object.assign(new Error("gone"), { code: "ENOENT" });
        }
        if (path === "locked.ts") {
          throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        }
        if (path === "busy.ts") {
          throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
        }
        return `contents for ${path}`;
      } finally {
        settled.add(path);
      }
    };

    const thrown = await hashSliceFiles(files, read, { concurrency: 2 }).catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(HashSliceFilesError);
    if (!(thrown instanceof HashSliceFilesError)) return;
    expect(thrown.failures.map(({ path, code }) => ({ path, code }))).toEqual([
      { path: "busy.ts", code: "EMFILE" },
      { path: "locked.ts", code: "EACCES" },
    ]);
    expect(thrown.message).toContain("busy.ts (EMFILE)");
    expect(thrown.message).toContain("locked.ts (EACCES)");
    expect(settled).toEqual(new Set(["busy.ts", "gone.ts", "locked.ts", "ok.ts"]));
    expect([...calls.values()].every((count) => count === 1)).toBe(true);
  });

  it("ignores trailing-whitespace / CRLF differences (drift normalization)", async () => {
    const lf = await hashSliceFiles(["x"], async () => "a\nb");
    const crlf = await hashSliceFiles(["x"], async () => "a  \r\nb\r\n");
    expect(lf["x"]).toBe(crlf["x"]);
  });
});

describe("computeScoutCacheKey", () => {
  const base = {
    prompt: "scout prompt",
    evidenceHash: computeScoutEvidenceHash({
      fileHashes: { "a.ts": "111", "b.ts": "222" },
      areaContext: [],
      nearbyPages: [],
    }),
    agentId: "claude",
    model: "sonnet" as string | null,
    effort: "medium" as string | null,
  };

  it("is stable for the same evidence fingerprint", () => {
    const k1 = computeScoutCacheKey(base);
    const k2 = computeScoutCacheKey(base);
    expect(k1).toBe(k2);
    expect(k1).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes when the evidence fingerprint changes", () => {
    const changed = computeScoutCacheKey({
      ...base,
      evidenceHash: computeScoutEvidenceHash({
        fileHashes: { "a.ts": "999", "b.ts": "222" },
        areaContext: [],
        nearbyPages: [],
      }),
    });
    expect(changed).not.toBe(computeScoutCacheKey(base));
  });

  it("changes when the prompt, agent, model, or effort changes", () => {
    const k = computeScoutCacheKey(base);
    expect(computeScoutCacheKey({ ...base, prompt: "other" })).not.toBe(k);
    expect(computeScoutCacheKey({ ...base, agentId: "codex" })).not.toBe(k);
    expect(computeScoutCacheKey({ ...base, model: null })).not.toBe(k);
    expect(computeScoutCacheKey({ ...base, effort: "low" })).not.toBe(k);
  });

  it("changes independently for relevant Area structure and nearby Page purpose", () => {
    const source = { "a.ts": "111" };
    const original = computeScoutEvidenceHash({
      fileHashes: source,
      areaContext: [{ id: "area-auth", parent: null, purpose: "Auth" }],
      nearbyPages: [{ id: "login", purpose: "Login flow" }],
    });
    const areaChanged = computeScoutEvidenceHash({
      fileHashes: source,
      areaContext: [{ id: "area-auth", parent: "root", purpose: "Auth" }],
      nearbyPages: [{ id: "login", purpose: "Login flow" }],
    });
    const nearbyChanged = computeScoutEvidenceHash({
      fileHashes: source,
      areaContext: [{ id: "area-auth", parent: null, purpose: "Auth" }],
      nearbyPages: [{ id: "login", purpose: "Session login flow" }],
    });

    expect(areaChanged).not.toBe(original);
    expect(nearbyChanged).not.toBe(original);
  });
});

describe("readScoutCache / writeScoutCache", () => {
  it("round-trips a stored result", async () => {
    const r = result({ candidates: [] as ScoutResult["candidates"] });
    await writeScoutCache(dir, "k1", r);
    expect(await readScoutCache(dir, "k1")).toEqual(r);
  });

  it("misses on an absent key", async () => {
    expect(await readScoutCache(dir, "nope")).toBeNull();
  });

  it("misses on malformed JSON or wrong shape", async () => {
    await writeFile(join(dir, "bad.json"), "{ not json", "utf8");
    await writeFile(join(dir, "wrong.json"), JSON.stringify({ nope: 1 }), "utf8");
    expect(await readScoutCache(dir, "bad")).toBeNull();
    expect(await readScoutCache(dir, "wrong")).toBeNull();
  });

  it("misses on incomplete candidates, invalid handoffs, and old versions", async () => {
    const fixtures = {
      missingCandidateFields: {
        version: SCOUT_CACHE_VERSION,
        result: result({ candidates: [{}] as ScoutResult["candidates"] }),
      },
      invalidHandoff: {
        version: SCOUT_CACHE_VERSION,
        result: result({
          handoffs: [
            { direction: "sideways", kind: "http", key: "GET /login" },
          ] as unknown as ScoutResult["handoffs"],
        }),
      },
      oldVersion: {
        version: SCOUT_CACHE_VERSION - 1,
        result: result(),
      },
    };

    for (const [key, fixture] of Object.entries(fixtures)) {
      await writeFile(join(dir, `${key}.json`), JSON.stringify(fixture), "utf8");
      expect(await readScoutCache(dir, key)).toBeNull();
    }
  });

  it("returns candidates whose references are safe for downstream access", async () => {
    await writeScoutCache(
      dir,
      "complete",
      result({
        candidates: [
          {
            candidateId: "candidate:login",
            title: "Login flow",
            type: "flow",
            purpose: "How login works.",
            topic: "Document login.",
            candidate_references: [{ kind: "file", path: "src/login.ts" }],
            seed_gaps_addressed: ["src/login.ts"],
          },
        ],
      }),
    );

    const cached = await readScoutCache(dir, "complete");
    expect(cached?.candidates[0].candidate_references[0].path).toBe("src/login.ts");
  });

  it("creates the cache directory on first write", async () => {
    const nested = join(dir, "a", "b", "scouts");
    await writeScoutCache(nested, "k", result());
    expect(await readScoutCache(nested, "k")).toEqual(result());
  });

  it("bounds a hot-file result before cache serialization", async () => {
    const nearbyPages = Array.from({ length: 2_000 }, (_, index) => ({
      id: `hot-${index}`,
      title: `Hot page ${index} ${"title ".repeat(500)}`,
      type: "module" as const,
      role: "content" as const,
      parent: "auth",
      purpose: `A page citing the hot file. ${"purpose ".repeat(500)}`,
    }));
    await writeScoutCache(dir, "hot", result({ nearbyPages }));

    const raw = await readFile(join(dir, "hot.json"), "utf8");
    expect(raw.length).toBeLessThanOrEqual(MAX_SCOUT_CACHE_CHARS);
    const cached = await readScoutCache(dir, "hot");
    expect(cached?.nearbyPages).toHaveLength(MAX_NEARBY_PAGES);
    expect(cached?.nearbyPages.every((page) => page.title.length <= MAX_SCOUT_PAGE_FIELD_CHARS)).toBe(true);
    expect(cached?.nearbyPages.every((page) => page.purpose.length <= MAX_SCOUT_PAGE_FIELD_CHARS)).toBe(true);
  });

  it("prunes by deterministic age and count order without deleting the key just written", async () => {
    // The write's clock runs a minute ahead of the file system, so the entry it
    // just wrote is both the oldest and stale by age — and must still survive.
    const base = Date.now();
    const now = base + 60_000;
    const fixtures = [
      ["old", base - 100_000], // stale by age
      ["middle", base + 40_000], // the oldest of the rest, and malformed
      ["fresh", base + 50_000],
    ] as const;
    for (const [key, mtime] of fixtures) {
      const path = join(dir, `${key}.json`);
      await writeFile(path, key === "middle" ? "{ malformed" : "{}", "utf8");
      await utimes(path, mtime / 1_000, mtime / 1_000);
    }

    await writeScoutCache(dir, "new", result({ sliceId: "new" }), {
      now,
      maxAgeMs: 30_000,
      maxEntries: 2,
    });

    // Age removes `old`; the count budget then removes the oldest eligible
    // entry, judged by its file alone, never `new.json`.
    expect((await readdir(dir)).sort()).toEqual(["fresh.json", "new.json"]);
    expect(await readScoutCache(dir, "new")).toEqual(result({ sliceId: "new" }));
  });

  it("removes stale entries below the count cap and tolerates malformed bodies", async () => {
    const now = Date.now();
    for (const [key, age] of [["stale", 10_000], ["unreadable", 100]] as const) {
      const path = join(dir, `${key}.json`);
      await writeFile(path, key === "stale" ? "not json" : "{}", "utf8");
      await utimes(path, (now - age) / 1_000, (now - age) / 1_000);
    }

    await writeScoutCache(dir, "fresh", result(), { now, maxAgeMs: 1_000, maxEntries: 20 });
    expect((await readdir(dir)).sort()).toEqual(["fresh.json", "unreadable.json"]);
    expect(await readScoutCache(dir, "unreadable")).toBeNull();
    expect(await readScoutCache(dir, "fresh")).toEqual(result());
  });

  it("prunes the Scout context decisions under the same budget", async () => {
    // One decision entry per slice id lives beside the scout entries; a new
    // slice id each run must not grow it without bound.
    const now = Date.now();
    const decisions = scoutContextDecisionsDir(dir);
    await mkdir(decisions, { recursive: true });
    for (const [key, age] of [["stale", 10_000], ["older", 300], ["recent", 200], ["newest", 100]] as const) {
      const path = join(decisions, `${key}.json`);
      await writeFile(path, "{}", "utf8");
      await utimes(path, (now - age) / 1_000, (now - age) / 1_000);
    }

    await writeScoutCache(dir, "fresh", result(), { now, maxAgeMs: 1_000, maxEntries: 2 });
    expect((await readdir(decisions)).sort()).toEqual(["newest.json", "recent.json"]);
    expect(await readScoutCache(dir, "fresh")).toEqual(result());
  });

  it("serializes concurrent writers and leaves a bounded, readable tail", async () => {
    const keys = Array.from({ length: 12 }, (_, index) => `key-${index}`);
    await Promise.all(
      keys.map((key) =>
        writeScoutCache(dir, key, result({ sliceId: key }), {
          maxEntries: 2,
          maxAgeMs: Infinity,
        }),
      ),
    );

    const files = (await readdir(dir)).sort();
    expect(files.length).toBeLessThanOrEqual(2);
    expect(files).toContain(`${keys[keys.length - 1]}.json`);
    for (const file of files) {
      const key = file.slice(0, -5);
      expect(await readScoutCache(dir, key)).not.toBeNull();
    }
  });

  it("does not fail a successful write when prune cleanup fails", async () => {
    _setScoutCachePruneHookForTests(async () => {
      throw new Error("simulated cleanup race");
    });
    try {
      await expect(writeScoutCache(dir, "cleanup-race", result())).resolves.toBeUndefined();
      expect(await readScoutCache(dir, "cleanup-race")).toEqual(result());
      expect((await stat(join(dir, "cleanup-race.json"))).isFile()).toBe(true);
    } finally {
      _setScoutCachePruneHookForTests(null);
    }
  });
});

describe("withScoutCache", () => {
  const fakeAgent = {
    id: "claude",
    version: "1.0",
    model: "sonnet" as string | null,
    effort: "medium" as string | null,
  };

  // Build a real on-disk cwd so the wrapper's fs reads resolve.
  const seedScope = async () => {
    const cwd = await scratchDir("scout-cwd-");
    await mkdir(join(cwd, "src", "auth"), { recursive: true });
    await mkdir(join(cwd, "src", "shared"), { recursive: true });
    await writeFile(join(cwd, "src/auth/login.ts"), "login", "utf8");
    await writeFile(join(cwd, "src/shared/session.ts"), "session", "utf8");
    return cwd;
  };

  it("runs the inner scout on a miss, then serves the second call from cache", async () => {
    const cwd = await seedScope();
    let calls = 0;
    const inner = (async () => {
      calls++;
      return { ok: true as const, result: result({ candidates: [] }) };
    }) as typeof proposeSliceScout;
    const cacheResults: string[] = [];
    const cached = withScoutCache(inner, {
      dir,
      // The wrapper reports the slice id so telemetry can attribute the
      // avoided invocation (COD-106).
      onCache: (value, sliceId) => cacheResults.push(`${value}:${sliceId}`),
    });

    const a = await cached({ slice: slice(), agent: fakeAgent as never, cwd });
    const b = await cached({ slice: slice(), agent: fakeAgent as never, cwd });

    expect(a.ok && b.ok).toBe(true);
    expect(calls).toBe(1); // second call was a cache hit
    expect(cacheResults).toEqual([`miss:${slice().id}`, `hit:${slice().id}`]);
    const files = await readdir(dir);
    expect(files).toHaveLength(1);
    await rm(cwd, { recursive: true, force: true });
  });

  it("preserves a hit when unrelated wiki context changes outside the slice", async () => {
    const cwd = await seedScope();
    let calls = 0;
    const inner = (async () => {
      calls++;
      return { ok: true as const, result: result() };
    }) as typeof proposeSliceScout;
    const cacheResults: string[] = [];
    const cached = withScoutCache(inner, { dir, onCache: (value) => cacheResults.push(value) });

    await cached({ slice: slice(), agent: fakeAgent as never, cwd });
    // A new unrelated Page is deliberately absent from this slice's local evidence.
    await cached({ slice: slice(), agent: fakeAgent as never, cwd });

    expect(calls).toBe(1);
    expect(cacheResults).toEqual(["miss", "hit"]);
    await rm(cwd, { recursive: true, force: true });
  });

  it("invalidates only when local Area or nearby Page evidence changes", async () => {
    const cwd = await seedScope();
    let calls = 0;
    const inner = (async () => {
      calls++;
      return { ok: true as const, result: result() };
    }) as typeof proposeSliceScout;
    const cached = withScoutCache(inner, { dir });

    await cached({ slice: slice(), agent: fakeAgent as never, cwd });
    await cached({
      slice: slice({
        areaContext: [{ ...slice().areaContext![0], parent: "platform" }],
      }),
      agent: fakeAgent as never,
      cwd,
    });
    await cached({
      slice: slice({
        nearbyPages: [{
          id: "page-login",
          title: "Login",
          type: "flow",
          role: "content",
          parent: "auth",
          purpose: "Changed locally related purpose",
        }],
      }),
      agent: fakeAgent as never,
      cwd,
    });

    expect(calls).toBe(3);
    await rm(cwd, { recursive: true, force: true });
  });

  it("invalidates on Agent or model identity", async () => {
    const cwd = await seedScope();
    let calls = 0;
    const inner = (async () => {
      calls++;
      return { ok: true as const, result: result() };
    }) as typeof proposeSliceScout;
    const cached = withScoutCache(inner, { dir });

    await cached({ slice: slice(), agent: fakeAgent as never, cwd });
    await cached({ slice: slice(), agent: { ...fakeAgent, id: "codex" } as never, cwd });
    await cached({ slice: slice(), agent: { ...fakeAgent, model: "opus" } as never, cwd });

    expect(calls).toBe(3);
    await rm(cwd, { recursive: true, force: true });
  });

  it("re-runs the scout when a scoped file changes", async () => {
    const cwd = await seedScope();
    let calls = 0;
    const inner = (async () => {
      calls++;
      return { ok: true as const, result: result() };
    }) as typeof proposeSliceScout;
    const cached = withScoutCache(inner, { dir });

    await cached({ slice: slice(), agent: fakeAgent as never, cwd });
    await writeFile(join(cwd, "src/auth/login.ts"), "login CHANGED", "utf8");
    await cached({ slice: slice(), agent: fakeAgent as never, cwd });

    expect(calls).toBe(2);
    await rm(cwd, { recursive: true, force: true });
  });

  it("does not cache a failed scout", async () => {
    const cwd = await seedScope();
    let calls = 0;
    const inner = (async () => {
      calls++;
      return { ok: false as const, error: "boom" };
    }) as typeof proposeSliceScout;
    const cached = withScoutCache(inner, { dir });

    await cached({ slice: slice(), agent: fakeAgent as never, cwd });
    await cached({ slice: slice(), agent: fakeAgent as never, cwd });

    expect(calls).toBe(2); // failure was never cached
    expect(await readdir(dir)).toHaveLength(0);
    await rm(cwd, { recursive: true, force: true });
  });

  it("misses on a cached result citing paths outside the slice scope", async () => {
    const cwd = await seedScope();
    // Simulate a pre-gate cache entry: same key, but a candidate references a
    // file that is neither a seed gap nor a context file of the slice.
    const poisoned = result({
      candidates: [
        {
          candidateId: "candidate:poisoned",
          title: "Models page",
          type: "flow",
          purpose: "p",
          topic: "t",
          candidate_references: [{ kind: "file", path: "src/outside/route.ts" }],
          seed_gaps_addressed: [],
        },
      ],
    });
    let calls = 0;
    const inner = (async () => {
      calls++;
      return { ok: true as const, result: result() };
    }) as typeof proposeSliceScout;
    const cached = withScoutCache(inner, { dir });

    // Seed the poisoned entry under the exact key the wrapper will compute.
    const first = await cached({ slice: slice(), agent: fakeAgent as never, cwd });
    expect(first.ok).toBe(true);
    const [file] = await readdir(dir);
    await writeFile(join(dir, file), JSON.stringify(poisoned), "utf8");

    const second = await cached({ slice: slice(), agent: fakeAgent as never, cwd });

    expect(calls).toBe(2); // poisoned entry read as a miss, scout re-ran
    expect(second.ok && second.result.candidates).toEqual([]);
    await rm(cwd, { recursive: true, force: true });
  });

  it("re-stamps the live slice's identity onto a cache hit", async () => {
    const cwd = await seedScope();
    // Store under one slice; the hit must carry the *current* slice's labels.
    const inner = (async () =>
      ({ ok: true as const, result: result({ sliceId: "stale", areaTitles: ["Old"] }) })) as typeof proposeSliceScout;
    const cached = withScoutCache(inner, { dir });

    await cached({ slice: slice(), agent: fakeAgent as never, cwd });
    const hit = await cached({
      slice: slice({ id: "area:auth", areaTitles: ["Auth"] }),
      agent: fakeAgent as never,
      cwd,
    });

    expect(hit.ok && hit.result.sliceId).toBe("area:auth");
    expect(hit.ok && hit.result.areaTitles).toEqual(["Auth"]);
    await rm(cwd, { recursive: true, force: true });
  });
});
