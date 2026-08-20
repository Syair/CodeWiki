/**
 * Restart-safe no-yield observations for Coverage Planning slices (COD-184,
 * ADR-0050).
 *
 * This is deliberately operational state, not Coverage truth. A slice is
 * exhausted only at one evidence hash, and a changed hash makes it live
 * again. The store contains no prompts or source bodies; it is safe to keep
 * under the wiki dir's derived `.cache` boundary.
 */

import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { atomicReplace } from "./atomic-file";
import { withCrossProcessLock } from "@/lib/fs/cross-process-lock";
import {
  sliceExhaustionLockDir,
  sliceExhaustionPath,
} from "./layout";
import type { PlanningSlice } from "./planning-slices";
import type { ScoutResult } from "./scout-run";

export const SLICE_EXHAUSTION_VERSION = 1;

export type ExhaustedSliceEntry = {
  /** Stable Planning slice identity (`area:…`, `boundary:…`, etc.). */
  sliceId: string;
  /** Evidence hash produced by the same scoped scout fingerprint as cache use. */
  evidenceHash: string;
  /** Last batch completion that observed this no-yield result. */
  exhaustedAt: string;
};

export type SliceExhaustionStore = {
  version: typeof SLICE_EXHAUSTION_VERSION;
  entries: ExhaustedSliceEntry[];
  updatedAt: string;
};

type SliceExhaustionFile = SliceExhaustionStore;

function emptyStore(now = new Date().toISOString()): SliceExhaustionStore {
  return {
    version: SLICE_EXHAUSTION_VERSION,
    entries: [],
    updatedAt: now,
  };
}

function validEntry(value: unknown): value is ExhaustedSliceEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<ExhaustedSliceEntry>;
  return (
    typeof entry.sliceId === "string" &&
    entry.sliceId.length > 0 &&
    typeof entry.evidenceHash === "string" &&
    entry.evidenceHash.length > 0 &&
    typeof entry.exhaustedAt === "string"
  );
}

function normalizeEntries(entries: readonly ExhaustedSliceEntry[]): ExhaustedSliceEntry[] {
  const bySlice = new Map<string, ExhaustedSliceEntry>();
  for (const entry of entries) {
    if (!validEntry(entry)) continue;
    // Last write wins for a slice, while sorting keeps the artifact stable.
    bySlice.set(entry.sliceId, {
      sliceId: entry.sliceId,
      evidenceHash: entry.evidenceHash,
      exhaustedAt: entry.exhaustedAt,
    });
  }
  return [...bySlice.values()].sort((a, b) => a.sliceId.localeCompare(b.sliceId));
}

function parseStore(value: unknown): SliceExhaustionStore | null {
  if (!value || typeof value !== "object") return null;
  const store = value as Partial<SliceExhaustionFile>;
  if (store.version !== SLICE_EXHAUSTION_VERSION || !Array.isArray(store.entries)) {
    return null;
  }
  return {
    version: SLICE_EXHAUSTION_VERSION,
    entries: normalizeEntries(store.entries),
    updatedAt: typeof store.updatedAt === "string" ? store.updatedAt : "",
  };
}

/** Read persisted state; a missing/corrupt artifact fails open to live work. */
export async function readSliceExhaustion(wikiDir: string): Promise<SliceExhaustionStore> {
  try {
    const parsed = parseStore(JSON.parse(await readFile(sliceExhaustionPath(wikiDir), "utf8")));
    return parsed ?? emptyStore();
  } catch {
    return emptyStore();
  }
}

/** Atomic persistence for operational state. */
export async function writeSliceExhaustion(
  wikiDir: string,
  store: SliceExhaustionStore,
  now = new Date().toISOString(),
): Promise<void> {
  const path = sliceExhaustionPath(wikiDir);
  await mkdir(dirname(path), { recursive: true });
  const normalized: SliceExhaustionStore = {
    version: SLICE_EXHAUSTION_VERSION,
    entries: normalizeEntries(store.entries),
    updatedAt: now,
  };
  await atomicReplace(path, JSON.stringify(normalized satisfies SliceExhaustionFile, null, 2));
}

const writes = new Map<string, Promise<unknown>>();

/** Serialize a store read-modify-write in this process and across processes. */
async function enqueueWrite<T>(wikiDir: string, work: () => Promise<T>): Promise<T> {
  const path = sliceExhaustionPath(wikiDir);
  const prior = writes.get(path) ?? Promise.resolve();
  const next = prior.catch(() => {}).then(() =>
    withCrossProcessLock(sliceExhaustionLockDir(wikiDir), work),
  );
  writes.set(path, next);
  try {
    return await next;
  } finally {
    if (writes.get(path) === next) writes.delete(path);
  }
}

export type ExhaustionObservation = Pick<ExhaustedSliceEntry, "sliceId" | "evidenceHash">;

/**
 * Derive no-yield observations from successful scouts and the final merged
 * pages. Failed scouts are absent from `scouts` and therefore cannot be
 * mistaken for evidence-backed exhaustion.
 */
export function noYieldObservations(input: {
  scouts: readonly Pick<ScoutResult, "sliceId" | "evidenceHash">[];
  survivingSliceIds: ReadonlySet<string> | readonly string[];
}): ExhaustionObservation[] {
  const surviving = input.survivingSliceIds instanceof Set
    ? input.survivingSliceIds
    : new Set(input.survivingSliceIds);
  return input.scouts
    .filter((scout) => !surviving.has(scout.sliceId) && scout.evidenceHash.length > 0)
    .map((scout) => ({ sliceId: scout.sliceId, evidenceHash: scout.evidenceHash }))
    .sort((a, b) => a.sliceId.localeCompare(b.sliceId));
}

/** Persist the successful batch's no-yield slice observations. */
export async function recordExhaustedSlices(input: {
  wikiDir: string;
  scouts: readonly Pick<ScoutResult, "sliceId" | "evidenceHash">[];
  survivingSliceIds: ReadonlySet<string> | readonly string[];
  now?: string;
}): Promise<void> {
  const observations = noYieldObservations(input);
  const surviving = input.survivingSliceIds instanceof Set
    ? input.survivingSliceIds
    : new Set(input.survivingSliceIds);
  if (observations.length === 0 && surviving.size === 0) return;
  const now = input.now ?? new Date().toISOString();
  await enqueueWrite(input.wikiDir, async () => {
    const store = await readSliceExhaustion(input.wikiDir);
    const bySlice = new Map(
      store.entries
        .filter((entry) => !surviving.has(entry.sliceId))
        .map((entry) => [entry.sliceId, entry]),
    );
    for (const observation of observations) {
      bySlice.set(observation.sliceId, {
        sliceId: observation.sliceId,
        evidenceHash: observation.evidenceHash,
        exhaustedAt: now,
      });
    }
    await writeSliceExhaustion(input.wikiDir, {
      ...store,
      entries: [...bySlice.values()],
    }, now);
  });
}

export function exhaustionBySlice(
  entries: readonly ExhaustedSliceEntry[],
): Map<string, ExhaustedSliceEntry> {
  return new Map(normalizeEntries(entries).map((entry) => [entry.sliceId, entry]));
}

/**
 * Filter only entries whose persisted evidence still matches current
 * evidence. Missing current hashes are fail-open: without a trustworthy
 * fingerprint, a scout remains eligible.
 */
export function filterExhaustedSlices(
  slices: readonly PlanningSlice[],
  entries: readonly ExhaustedSliceEntry[],
  currentEvidenceHashes: ReadonlyMap<string, string>,
): PlanningSlice[] {
  const exhausted = exhaustionBySlice(entries);
  return slices.filter((slice) => {
    const entry = exhausted.get(slice.id);
    const current = currentEvidenceHashes.get(slice.id);
    return !entry || current === undefined || entry.evidenceHash !== current;
  });
}

/** Pure count of exhausted slices under the current evidence snapshot. */
export function countCurrentExhaustedSlices(
  entries: readonly ExhaustedSliceEntry[],
  currentEvidenceHashes: ReadonlyMap<string, string>,
  eligibleSliceIds?: ReadonlySet<string> | readonly string[],
): number {
  const eligible = eligibleSliceIds === undefined
    ? undefined
    : eligibleSliceIds instanceof Set
      ? eligibleSliceIds
      : new Set(eligibleSliceIds);
  let count = 0;
  for (const entry of entries) {
    if (
      currentEvidenceHashes.get(entry.sliceId) === entry.evidenceHash &&
      (eligible === undefined || eligible.has(entry.sliceId))
    ) count++;
  }
  return count;
}

export type RefreshedSliceExhaustion = {
  store: SliceExhaustionStore;
  /** Hashes that could be computed for live entries; failures are omitted. */
  currentEvidenceHashes: Map<string, string>;
  revivedSliceIds: string[];
};

/**
 * Reconcile stored entries with current evidence. Changed evidence revives a
 * slice and is removed from the artifact; a hash/read failure retains the old
 * entry but leaves that slice eligible (fail-open, never silently suppressing
 * work).
 */
export async function refreshSliceExhaustion(input: {
  wikiDir: string;
  slices: readonly PlanningSlice[];
  evidenceHashFor: (slice: PlanningSlice) => Promise<string>;
}): Promise<RefreshedSliceExhaustion> {
  const store = await readSliceExhaustion(input.wikiDir);
  if (store.entries.length === 0) {
    return { store, currentEvidenceHashes: new Map(), revivedSliceIds: [] };
  }
  const liveById = new Map(input.slices.map((slice) => [slice.id, slice]));
  const current = new Map<string, string>();
  const revived: string[] = [];
  const staleEvidence = new Map<string, string>();
  await Promise.all(
    store.entries.map(async (entry) => {
      const slice = liveById.get(entry.sliceId);
      if (!slice) return;
      try {
        const hash = await input.evidenceHashFor(slice);
        current.set(entry.sliceId, hash);
        if (hash !== entry.evidenceHash) {
          revived.push(entry.sliceId);
          staleEvidence.set(entry.sliceId, entry.evidenceHash);
        }
      } catch {
        // Keep the old entry for a later retry, but do not filter this slice.
      }
    }),
  );

  if (staleEvidence.size > 0) {
    await enqueueWrite(input.wikiDir, async () => {
      const latest = await readSliceExhaustion(input.wikiDir);
      const entries = latest.entries.filter(
        (entry) => staleEvidence.get(entry.sliceId) !== entry.evidenceHash,
      );
      if (entries.length !== latest.entries.length) {
        await writeSliceExhaustion(input.wikiDir, { ...latest, entries });
      }
    });
    const refreshed = await readSliceExhaustion(input.wikiDir);
    return {
      store: refreshed,
      currentEvidenceHashes: current,
      revivedSliceIds: [...new Set(revived)].sort(),
    };
  }
  return { store, currentEvidenceHashes: current, revivedSliceIds: [...new Set(revived)].sort() };
}

/** Alias used by callers that describe this operation as revival. */
export const reviveExhaustedSlices = refreshSliceExhaustion;
