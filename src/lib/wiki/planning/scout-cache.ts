/**
 * Scout result cache: persistent, content-addressed reuse of scout proposals.
 *
 * A planning batch (COD-94) re-scouts every selected slice on each run — one LLM
 * agent call apiece (`runScouts` → `proposeSliceScout`). That is pure token spend
 * whenever nothing a scout actually reads has changed. This cache keys a
 * `ScoutResult` by a fingerprint of *everything a scout sees*:
 *
 *   - the exact scout prompt (so any prompt-template edit invalidates the cache
 *     automatically — no manual version bump needed for prompt changes),
 *   - the bound agent id + model + effort selection,
 *   - a content hash of every file in the slice's scope (seed gaps ∪ context) —
 *     the piece that makes the id-stable `area:<id>` key safe: edit a scoped
 *     file, its hash changes, the key changes, and only that one scout re-runs.
 *
 * Advisory only: a missing, unreadable, or malformed entry is a *miss*, never an
 * error — the caller falls back to a live scout. Nothing here is committed; the
 * cache lives under a gitignored dot-dir (`scoutCacheDir`). This mirrors the
 * compile cache's "hash the source, never trust time" contract
 * (`compile-cache.ts`), extended from an in-process map to on-disk persistence so
 * hits survive across separate plan requests.
 *
 * One file per key (`<key>.json`) — scouts write concurrently (bounded by
 * `SCOUT_CONCURRENCY`), and per-key files keep those writes race-free without a
 * read-modify-write over a shared manifest.
 */

import { createHash } from "node:crypto";
import { readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { contentHash } from "@/lib/drift/hash";
import { ScoutResultSchema, type ScoutResult } from "./scout-schema";
import { versionedArtifact } from "@/lib/wiki/runtime/versioned-artifact";
import {
  boundScoutSliceEvidence,
  MAX_SCOUT_CACHE_CHARS,
  MAX_SCOUT_CACHE_TOKENS,
  type NearbyPage,
  withinScoutBudget,
} from "./planning-slices";

/**
 * Bumped when a change to `ScoutOutputSchema` (or scout post-processing) would
 * alter a cached result *without* changing the prompt text — a prompt edit
 * already invalidates on its own, since the prompt is part of the key.
 */
export const SCOUT_CACHE_VERSION = 8;

/** Maximum number of entries retained in one persistent scout-cache directory. */
export const SCOUT_CACHE_MAX_ENTRIES = 256;
/** Entries older than this are stale even when the count budget is not full. */
const SCOUT_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1_000;

const ScoutCacheEntrySchema = z.object({ result: ScoutResultSchema });

/**
 * One entry file. Unlike the single-artifact caches, the budget guard runs on
 * the raw bytes: a hostile or runaway entry must be rejected before it is
 * parsed into memory, and the same bound gates the write.
 */
function entryArtifact(dir: string, key: string) {
  return versionedArtifact({
    path: join(dir, `${key}.json`),
    version: SCOUT_CACHE_VERSION,
    schema: ScoutCacheEntrySchema,
    accept: (raw) => withinScoutBudget(raw, MAX_SCOUT_CACHE_CHARS, MAX_SCOUT_CACHE_TOKENS),
  });
}

export type ScoutCachePruneOptions = {
  /** Test/caller override for the deterministic count budget. */
  maxEntries?: number;
  /** Test/caller override for the age budget. */
  maxAgeMs?: number;
  /** Stable clock for tests; defaults to Date.now(). */
  now?: number;
};

type ScoutCacheFile = { name: string; path: string; mtimeMs: number };

// A write and its following prune are one directory transaction. Without this
// queue, concurrent writers can each prune based on a different snapshot and
// delete the file another writer just published. The queue is process-local;
// atomicReplace remains the cross-process safety boundary.
const directoryTails = new Map<string, Promise<void>>();
let pruneHookForTests: ((dir: string, key: string) => Promise<void>) | null = null;

/** Test-only seam for proving a prune failure cannot fail a successful write. */
export function _setScoutCachePruneHookForTests(
  hook: ((dir: string, key: string) => Promise<void>) | null,
): void {
  pruneHookForTests = hook;
}

function enqueueDirectoryTask(dir: string, task: () => Promise<void>): Promise<void> {
  const previous = directoryTails.get(dir) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(task);
  directoryTails.set(dir, current);
  void current.finally(() => {
    if (directoryTails.get(dir) === current) directoryTails.delete(dir);
  }).catch(() => {});
  return current;
}

function boundedPruneOptions(options?: ScoutCachePruneOptions): Required<ScoutCachePruneOptions> {
  const maxEntries = Number.isFinite(options?.maxEntries)
    ? Math.max(0, Math.floor(options!.maxEntries!))
    : SCOUT_CACHE_MAX_ENTRIES;
  const maxAgeMs = options?.maxAgeMs === Infinity
    ? Infinity
    : Number.isFinite(options?.maxAgeMs)
      ? Math.max(0, options!.maxAgeMs!)
      : SCOUT_CACHE_MAX_AGE_MS;
  const now = Number.isFinite(options?.now) ? options!.now! : Date.now();
  return { maxEntries, maxAgeMs, now };
}

async function pruneScoutCacheDirectory(
  dir: string,
  keyToKeep: string | undefined,
  options?: ScoutCachePruneOptions,
): Promise<void> {
  const budget = boundedPruneOptions(options);
  let directoryEntries;
  try {
    directoryEntries = await readdir(dir, { withFileTypes: true });
  } catch {
    // A cache directory can disappear between an advisory write and cleanup.
    return;
  }

  const files: ScoutCacheFile[] = [];
  for (const entry of directoryEntries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const path = join(dir, entry.name);
    try {
      const metadata = await stat(path);
      if (metadata.isFile()) files.push({ name: entry.name, path, mtimeMs: metadata.mtimeMs });
    } catch {
      // Another writer may have replaced or removed this entry. It is not a
      // reason to fail the successful scout or make pruning retry forever.
    }
  }

  const keepName = keyToKeep ? `${keyToKeep}.json` : undefined;
  const ordered = files.slice().sort((a, b) =>
    a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name),
  );
  const stale = new Set(
    ordered
      .filter((file) => file.name !== keepName && budget.now - file.mtimeMs > budget.maxAgeMs)
      .map((file) => file.name),
  );
  const remaining = ordered.filter((file) => !stale.has(file.name));
  const overage = Math.max(0, remaining.length - budget.maxEntries);
  const byCount = remaining
    .filter((file) => file.name !== keepName)
    .slice(0, overage)
    .map((file) => file.name);
  const remove = [...stale, ...byCount];

  for (const name of remove) {
    await unlink(join(dir, name)).catch(() => {});
  }
}

/** Best-effort deterministic count/age pruning for a scout-cache directory. */
export async function pruneScoutCache(
  dir: string,
  keyToKeep?: string,
  options?: ScoutCachePruneOptions,
): Promise<void> {
  await enqueueDirectoryTask(dir, () => pruneScoutCacheDirectory(dir, keyToKeep, options)).catch(() => {});
}

/** Sentinel hash for a scoped file that is confirmed missing. */
export const MISSING = "∅"; // ∅

/**
 * File reads are intentionally narrower than Agent concurrency. A Planning
 * slice normally has at most a few dozen files, but the same helper is also
 * used by the persisted frontier and proposal backlog. Keeping this pool
 * bounded prevents a large backlog from opening one descriptor per path.
 */
/** Default number of file reads allowed in flight by {@link hashSliceFiles}. */
const DEFAULT_HASH_CONCURRENCY = 8;
/** Hard upper bound on file reads, even when a caller requests a larger pool. */
const MAX_HASH_CONCURRENCY = 32;

export type HashSliceFileFailure = {
  path: string;
  error: unknown;
  code?: string;
};

/** Operational failures are distinct from a source path that disappeared. */
export class HashSliceFilesError extends Error {
  readonly failures: readonly HashSliceFileFailure[];

  constructor(failures: readonly HashSliceFileFailure[]) {
    const ordered = [...failures].sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    );
    const summary = ordered
      .map(({ path, error, code }) => {
        const label = code ? `${path} (${code})` : path;
        return `${label}: ${error instanceof Error ? error.message : String(error)}`;
      })
      .join("; ");
    super(`Failed to hash ${ordered.length} file${ordered.length === 1 ? "" : "s"}: ${summary}`);
    this.name = "HashSliceFilesError";
    this.failures = ordered;
  }
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function isMissingError(error: unknown): boolean {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

function boundedHashConcurrency(options: HashSliceFilesOptions | undefined): number {
  const requested = options?.concurrency;
  if (!Number.isFinite(requested)) return DEFAULT_HASH_CONCURRENCY;
  return Math.max(1, Math.min(MAX_HASH_CONCURRENCY, Math.floor(requested!)));
}

export type HashSliceFilesOptions = {
  /** Override the pool width in tests or a caller with a tighter descriptor budget. */
  concurrency?: number;
};

/**
 * Content-hash every file in a slice's scope, keyed by path. Paths are deduped
 * and read through a bounded worker pool. A source path that disappeared
 * (`ENOENT`/`ENOTDIR`) contributes a stable {@link MISSING} marker so it still
 * fingerprints deterministically; permission, descriptor, and other read
 * failures are collected and thrown as a {@link HashSliceFilesError} after all
 * workers settle. Operational failures must never masquerade as a valid cache
 * fingerprint.
 */
export async function hashSliceFiles(
  files: readonly string[],
  read: (path: string) => Promise<string>,
  options?: HashSliceFilesOptions,
): Promise<Record<string, string>> {
  const unique = [...new Set(files)].sort();
  if (unique.length === 0) return {};

  const hashes = new Map<string, string>();
  const failures: HashSliceFileFailure[] = [];
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = cursor++;
      if (index >= unique.length) return;
      const path = unique[index];
      try {
        hashes.set(path, contentHash(await read(path)));
      } catch (error) {
        if (isMissingError(error)) hashes.set(path, MISSING);
        else failures.push({ path, error, code: errorCode(error) });
      }
    }
  };

  const width = Math.min(unique.length, boundedHashConcurrency(options));
  await Promise.all(Array.from({ length: width }, () => worker()));
  if (failures.length > 0) throw new HashSliceFilesError(failures);

  // Worker completion order is intentionally not part of the fingerprint.
  // Rebuild the object in sorted path order so callers that enumerate it also
  // see deterministic output.
  return Object.fromEntries(unique.map((path) => [path, hashes.get(path)!]));
}

/**
 * The cache key: a sha256 over the canonical fingerprint. `fileHashes` is
 * serialized in sorted-key order so the digest is stable regardless of read
 * order; `prompt` folds in the whole prompt-affecting surface of the slice.
 */
export function computeScoutCacheKey(input: {
  prompt: string;
  evidenceHash: string;
  agentId: string;
  model: string | null;
  effort: string | null;
}): string {
  const payload = JSON.stringify({
    v: SCOUT_CACHE_VERSION,
    agent: input.agentId,
    model: input.model ?? null,
    effort: input.effort ?? null,
    // Callers normally pass buildScoutPrompt's bounded output. Keep this
    // primitive safe for direct use as well so the key never serializes an
    // unbounded prompt by accident.
    prompt: input.prompt.slice(0, MAX_SCOUT_CACHE_CHARS),
    evidence: input.evidenceHash,
  });
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

/**
 * Relevant-evidence fingerprint used by human defer decisions. It deliberately
 * excludes prompt wording, Agent, and model: only scoped source and nearby wiki
 * context can revive a deferred concept.
 */
export function computeScoutEvidenceHash(input: {
  fileHashes: Record<string, string>;
  areaContext: unknown;
  nearbyPages: unknown;
}): string {
  const normalized = boundScoutSliceEvidence({
    areaContext: Array.isArray(input.areaContext)
      ? (input.areaContext as NearbyPage[])
      : [],
    nearbyPages: Array.isArray(input.nearbyPages)
      ? (input.nearbyPages as NearbyPage[])
      : [],
  });
  const payload = JSON.stringify({
    v: SCOUT_CACHE_VERSION,
    files: Object.keys(input.fileHashes)
      .sort()
      .map((path) => [path, input.fileHashes[path]]),
    areas: normalized.areaContext,
    nearbyPages: normalized.nearbyPages,
  });
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

/**
 * Read a cached `ScoutResult` by key, or `null` on any miss — absent file,
 * unreadable, malformed JSON, or a shape that isn't a scout result. Never
 * throws: a corrupt entry is indistinguishable from a cold cache.
 */
export async function readScoutCache(
  dir: string,
  key: string,
): Promise<ScoutResult | null> {
  return (await entryArtifact(dir, key).read())?.result ?? null;
}

/**
 * Persist a `ScoutResult` under its key. Advisory: a write failure (read-only
 * fs, race, ENOSPC) is swallowed — a scout run must never break because its
 * result could not be cached.
 */
export async function writeScoutCache(
  dir: string,
  key: string,
  result: ScoutResult,
  options?: ScoutCachePruneOptions,
): Promise<void> {
  try {
    const nearbyPages = boundScoutSliceEvidence({
      nearbyPages: result.nearbyPages,
    }).nearbyPages;
    const bounded = ScoutResultSchema.safeParse({ ...result, nearbyPages });
    if (!bounded.success) return;
    const entry = entryArtifact(dir, key);
    const serialized = entry.serialize({ result: bounded.data });
    // An unusually large Agent response should not turn the persistent cache
    // into an unbounded payload. It remains a successful live result; only the
    // advisory reuse entry is skipped and the next run can scout again.
    if (!withinScoutBudget(serialized, MAX_SCOUT_CACHE_CHARS, MAX_SCOUT_CACHE_TOKENS)) return;
    await enqueueDirectoryTask(dir, async () => {
      // Keep the durable write atomic; a cache reader can observe either the
      // prior complete entry or this complete entry, never a partial JSON file.
      await entry.writeSerialized(serialized);
      try {
        if (pruneHookForTests) await pruneHookForTests(dir, key);
        else await pruneScoutCacheDirectory(dir, key, options);
      } catch {
        // Cleanup is advisory. A successful scout result must still be usable
        // when a filesystem race or an injected cleanup failure occurs.
      }
    });
  } catch {
    // best-effort — the next run simply misses and re-scouts.
  }
}
