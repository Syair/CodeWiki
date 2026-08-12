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
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { contentHash } from "@/lib/drift/hash";
import { ScoutResultSchema, type ScoutResult } from "./scout-schema";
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

const ScoutCacheEntrySchema = z.object({
  version: z.literal(SCOUT_CACHE_VERSION),
  result: ScoutResultSchema,
});

/** Sentinel hash for a scoped file that is confirmed missing. */
const MISSING = "∅"; // ∅

/**
 * File reads are intentionally narrower than Agent concurrency. A Planning
 * slice normally has at most a few dozen files, but the same helper is also
 * used by the persisted frontier and proposal backlog. Keeping this pool
 * bounded prevents a large backlog from opening one descriptor per path.
 */
/** Default number of file reads allowed in flight by {@link hashSliceFiles}. */
export const DEFAULT_HASH_CONCURRENCY = 8;
/** Hard upper bound on file reads, even when a caller requests a larger pool. */
export const MAX_HASH_CONCURRENCY = 32;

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
  try {
    const raw = await readFile(join(dir, `${key}.json`), "utf8");
    if (!withinScoutBudget(raw, MAX_SCOUT_CACHE_CHARS, MAX_SCOUT_CACHE_TOKENS)) return null;
    const parsed = ScoutCacheEntrySchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.result : null;
  } catch {
    return null;
  }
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
): Promise<void> {
  try {
    const nearbyPages = boundScoutSliceEvidence({
      nearbyPages: result.nearbyPages,
    }).nearbyPages;
    const bounded = ScoutResultSchema.safeParse({ ...result, nearbyPages });
    if (!bounded.success) return;
    const serialized = JSON.stringify({
      version: SCOUT_CACHE_VERSION,
      result: bounded.data,
    });
    // An unusually large Agent response should not turn the persistent cache
    // into an unbounded payload. It remains a successful live result; only the
    // advisory reuse entry is skipped and the next run can scout again.
    if (!withinScoutBudget(serialized, MAX_SCOUT_CACHE_CHARS, MAX_SCOUT_CACHE_TOKENS)) return;
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${key}.json`), serialized, "utf8");
  } catch {
    // best-effort — the next run simply misses and re-scouts.
  }
}
