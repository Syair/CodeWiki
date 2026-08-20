/**
 * Durable Coverage campaign state (COD-186).
 *
 * This module is deliberately below the Planning entrypoints. It owns only
 * the small, versioned machine-local record and its reservation transaction;
 * it never imports `planning-ops`, so an Agent call can reserve capacity
 * without creating a lifecycle cycle.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { atomicReplace } from "./atomic-file";
import { coverageCampaignLockDir, coverageCampaignPath } from "./layout";
import { withCrossProcessLock } from "@/lib/fs/cross-process-lock";
import { DEFAULT_PAGE_BUDGET } from "./merge-run";

export const COVERAGE_CAMPAIGN_VERSION = 1 as const;
/** Two default reviewable page budgets keep the unattended stock small and bounded. */
export const DEFAULT_COVERAGE_CAMPAIGN_QUEUE_STOCK = 2 * DEFAULT_PAGE_BUDGET;

export const COVERAGE_CAMPAIGN_STOP_REASONS = [
  "cancelled",
  "application-restarted",
  "call-limit",
  "token-limit",
  "time-limit",
  "no-work",
  "planning-error",
  "error",
  "rate-limited",
] as const;

export type CoverageCampaignStopReason = (typeof COVERAGE_CAMPAIGN_STOP_REASONS)[number];
export type CoverageCampaignStatus = "running" | "waiting-review" | "stopped";

export type CoverageCampaignCounters = {
  agentCalls: number;
  estimatedTokens: number;
  elapsedMs: number;
};

export type CoverageCampaignRecord = {
  version: typeof COVERAGE_CAMPAIGN_VERSION;
  id: string;
  status: CoverageCampaignStatus;
  stopReason: CoverageCampaignStopReason | null;
  agentId: string;
  model: string | null;
  effort: string | null;
  envelope: CoverageCampaignCounters;
  /** Minimum ready proposal stock the campaign refills between reviews. */
  queueStock: number;
  /** Start of the current active interval; null while stopped. */
  activeStartedAt?: string | null;
  consumed: CoverageCampaignCounters;
  reserved: CoverageCampaignCounters;
  remaining: CoverageCampaignCounters;
  batchesRun: number;
  createdAt: string;
  updatedAt: string;
  stoppedAt: string | null;
  /** Number of approved entries requeued after live evidence changed. */
  staleRequeued?: number;
};

export type CoverageCampaignCreateInput = {
  id?: string;
  agentId: string;
  model?: string | null;
  effort?: string | null;
  envelope: CoverageCampaignCounters;
  queueStock?: number;
  now?: number;
};

export type CoverageCampaignStoreFailureCode = "active" | "corrupt";

export class CoverageCampaignStoreError extends Error {
  constructor(
    readonly code: CoverageCampaignStoreFailureCode,
    message: string,
  ) {
    super(message);
    this.name = "CoverageCampaignStoreError";
  }
}

const CounterSchema = z.object({
  agentCalls: z.number().int().nonnegative(),
  estimatedTokens: z.number().int().nonnegative(),
  elapsedMs: z.number().int().nonnegative(),
});

const CampaignSchema = z.object({
  version: z.literal(COVERAGE_CAMPAIGN_VERSION),
  id: z.string().min(1),
  status: z.enum(["running", "waiting-review", "stopped"]),
  stopReason: z.enum(COVERAGE_CAMPAIGN_STOP_REASONS).nullable(),
  agentId: z.string().min(1),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  envelope: CounterSchema,
  queueStock: z.number().int().positive().default(DEFAULT_COVERAGE_CAMPAIGN_QUEUE_STOCK),
  activeStartedAt: z.string().datetime().nullable().default(null),
  consumed: CounterSchema,
  reserved: CounterSchema,
  remaining: CounterSchema,
  batchesRun: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  stoppedAt: z.string().datetime().nullable(),
  staleRequeued: z.number().int().nonnegative().default(0),
});

type ReadStoredResult =
  | { kind: "missing" }
  | { kind: "corrupt" }
  | { kind: "valid"; record: CoverageCampaignRecord };

function nowIso(now = Date.now()): string {
  return new Date(now).toISOString();
}

function positiveBound(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function validEnvelope(envelope: CoverageCampaignCounters): boolean {
  return (
    positiveBound(envelope.agentCalls) &&
    positiveBound(envelope.estimatedTokens) &&
    positiveBound(envelope.elapsedMs)
  );
}

function remainingFor(
  envelope: CoverageCampaignCounters,
  consumed: CoverageCampaignCounters,
  reserved: CoverageCampaignCounters,
): CoverageCampaignCounters {
  return {
    agentCalls: Math.max(0, envelope.agentCalls - consumed.agentCalls - reserved.agentCalls),
    estimatedTokens: Math.max(
      0,
      envelope.estimatedTokens - consumed.estimatedTokens - reserved.estimatedTokens,
    ),
    elapsedMs: Math.max(0, envelope.elapsedMs - consumed.elapsedMs),
  };
}

function activeElapsedFor(record: CoverageCampaignRecord, now: number): number {
  if (record.status === "stopped") return record.consumed.elapsedMs;
  const anchor = record.activeStartedAt
    ? Date.parse(record.activeStartedAt)
    : Date.parse(record.createdAt);
  const interval = Math.max(0, now - anchor);
  // v1 active records had no anchor and may already contain elapsed time from
  // the old createdAt-based accounting. Do not double-charge that interval.
  return record.activeStartedAt
    ? record.consumed.elapsedMs + interval
    : Math.max(record.consumed.elapsedMs, interval);
}

function remainingPositive(record: CoverageCampaignRecord): boolean {
  const remaining = remainingFor(record.envelope, record.consumed, record.reserved);
  return remaining.agentCalls > 0 && remaining.estimatedTokens > 0 && remaining.elapsedMs > 0;
}

function resumableStopReason(record: CoverageCampaignRecord): boolean {
  return (
    record.status === "stopped" &&
    (record.stopReason === "application-restarted" ||
      record.stopReason === "rate-limited" ||
      record.stopReason === "cancelled")
  );
}
function active(record: CoverageCampaignRecord | null): boolean {
  return record?.status === "running" || record?.status === "waiting-review";
}

async function readStored(path: string): Promise<ReadStoredResult> {
  try {
    const raw = await readFile(path, "utf8");
    const parsed: unknown = JSON.parse(raw);
    const checked = CampaignSchema.safeParse(parsed);
    return checked.success
      ? { kind: "valid", record: checked.data }
      : { kind: "corrupt" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { kind: "missing" };
    return { kind: "corrupt" };
  }
}

async function writeRecord(wikiDir: string, record: CoverageCampaignRecord): Promise<void> {
  const path = coverageCampaignPath(wikiDir);
  await mkdir(dirname(path), { recursive: true });
  await atomicReplace(path, JSON.stringify(record, null, 2));
}

/** Read the durable record. Missing or malformed state is intentionally null. */
export async function readCoverageCampaign(wikiDir: string): Promise<CoverageCampaignRecord | null> {
  const stored = await readStored(coverageCampaignPath(wikiDir));
  return stored.kind === "valid" ? stored.record : null;
}

/** Refresh cumulative active usage and stop an active campaign at its deadline. */
export async function refreshCoverageCampaign(
  wikiDir: string,
  now = Date.now(),
): Promise<CoverageCampaignRecord | null> {
  return withCrossProcessLock(coverageCampaignLockDir(wikiDir), async () => {
    const stored = await readStored(coverageCampaignPath(wikiDir));
    if (stored.kind !== "valid") return null;
    const current = stored.record;
    if (current.status === "stopped") return current;
    const elapsedMs = activeElapsedFor(current, now);
    const timestamp = nowIso(now);
    const expired = elapsedMs >= current.envelope.elapsedMs;
    const consumed = {
      ...current.consumed,
      elapsedMs,
    };
    const next: CoverageCampaignRecord = {
      ...current,
      consumed,
      remaining: remainingFor(current.envelope, consumed, current.reserved),
      activeStartedAt: expired ? null : timestamp,
      status: expired ? "stopped" : current.status,
      stopReason: expired ? "time-limit" : current.stopReason,
      stoppedAt: expired ? timestamp : current.stoppedAt,
      updatedAt: timestamp,
    };
    if (
      next.status === current.status &&
      next.stopReason === current.stopReason &&
      next.consumed.elapsedMs === current.consumed.elapsedMs &&
      next.remaining.elapsedMs === current.remaining.elapsedMs &&
      next.activeStartedAt === current.activeStartedAt
    ) {
      return current;
    }
    await writeRecord(wikiDir, next);
    return next;
  });
}
/** Whether a record occupies the project's one campaign slot. */
export function isCoverageCampaignActive(record: CoverageCampaignRecord | null): boolean {
  return active(record);
}
/** Canonical predicate for whether a stopped campaign may be explicitly resumed. */
export function isCoverageCampaignResumable(record: CoverageCampaignRecord | null): boolean {
  if (!record || record.status !== "stopped") return false;
  if (
    record.stopReason !== "application-restarted" &&
    record.stopReason !== "rate-limited" &&
    record.stopReason !== "cancelled"
  ) return false;
  return remainingPositive(record);
}

/** Create or replace a stopped record; an active record is a singleton conflict. */
export async function createCoverageCampaign(
  wikiDir: string,
  input: CoverageCampaignCreateInput,
): Promise<CoverageCampaignRecord> {
  if (!input.agentId.trim()) throw new CoverageCampaignStoreError("corrupt", "agentId is required");
  if (!validEnvelope(input.envelope)) {
    throw new CoverageCampaignStoreError("corrupt", "campaign bounds must be positive integers");
  }
  const queueStock = input.queueStock ?? DEFAULT_COVERAGE_CAMPAIGN_QUEUE_STOCK;
  if (!positiveBound(queueStock)) {
    throw new CoverageCampaignStoreError("corrupt", "queueStock must be a positive integer");
  }
  const createdAt = nowIso(input.now);
  return withCrossProcessLock(coverageCampaignLockDir(wikiDir), async () => {
    const stored = await readStored(coverageCampaignPath(wikiDir));
    if (stored.kind === "corrupt") {
      throw new CoverageCampaignStoreError("corrupt", "Coverage campaign record is corrupt");
    }
    if (stored.kind === "valid" && active(stored.record)) {
      throw new CoverageCampaignStoreError("active", "A Coverage campaign is already active");
    }
    const zero: CoverageCampaignCounters = { agentCalls: 0, estimatedTokens: 0, elapsedMs: 0 };
    const record: CoverageCampaignRecord = {
      version: COVERAGE_CAMPAIGN_VERSION,
      id: input.id ?? `campaign-${randomUUID()}`,
      status: "running",
      stopReason: null,
      agentId: input.agentId,
      model: input.model ?? null,
      effort: input.effort ?? null,
      envelope: { ...input.envelope },
      queueStock,
      activeStartedAt: createdAt,
      consumed: { ...zero },
      reserved: { ...zero },
      remaining: { ...input.envelope },
      batchesRun: 0,
      createdAt,
      updatedAt: createdAt,
      stoppedAt: null,
      staleRequeued: 0,
    };
    await writeRecord(wikiDir, record);
    return record;
  });
}

/** Mutate one record under the same cross-process lock and atomic replace. */
export async function updateCoverageCampaign(
  wikiDir: string,
  update: (record: CoverageCampaignRecord) => CoverageCampaignRecord,
): Promise<CoverageCampaignRecord | null> {
  return withCrossProcessLock(coverageCampaignLockDir(wikiDir), async () => {
    const stored = await readStored(coverageCampaignPath(wikiDir));
    if (stored.kind !== "valid") return null;
    const next = update(stored.record);
    const checked = CampaignSchema.safeParse(next);
    if (!checked.success) throw new CoverageCampaignStoreError("corrupt", "Invalid campaign update");
    await writeRecord(wikiDir, checked.data);
    return checked.data;
  });
}

export async function incrementCoverageCampaignStaleRequeued(
  wikiDir: string,
  count: number,
  now = Date.now(),
  expectedCampaignId?: string,
  allowStopped = false,
): Promise<CoverageCampaignRecord | null> {
  if (!Number.isSafeInteger(count) || count <= 0) return readCoverageCampaign(wikiDir);
  return updateCoverageCampaign(wikiDir, (record) => {
    const statusAllowed = record.status === "running" || record.status === "waiting-review" ||
      (allowStopped && record.status === "stopped");
    if ((expectedCampaignId && record.id !== expectedCampaignId) || !statusAllowed) return record;
    return {
      ...record,
      staleRequeued: (record.staleRequeued ?? 0) + count,
      updatedAt: nowIso(now),
    };
  });
}
export async function stopCoverageCampaign(
  wikiDir: string,
  reason: CoverageCampaignStopReason,
  now = Date.now(),
  expectedCampaignId?: string,
): Promise<CoverageCampaignRecord | null> {
  return updateCoverageCampaign(wikiDir, (record) => {
    if (expectedCampaignId && record.id !== expectedCampaignId) return record;
    if (record.status === "stopped") return record;
    const timestamp = nowIso(now);
    const consumed = {
      ...record.consumed,
      elapsedMs: activeElapsedFor(record, now),
    };
    return {
      ...record,
      status: "stopped",
      stopReason: reason,
      stoppedAt: timestamp,
      updatedAt: timestamp,
      activeStartedAt: null,
      consumed,
      remaining: remainingFor(record.envelope, consumed, record.reserved),
    };
  });
}

/** Fold orphaned reservations into consumed capacity without resuming. */
export async function prepareCoverageCampaignResume(
  wikiDir: string,
  expectedCampaignId: string,
  now = Date.now(),
): Promise<CoverageCampaignRecord | null> {
  return withCrossProcessLock(coverageCampaignLockDir(wikiDir), async () => {
    const stored = await readStored(coverageCampaignPath(wikiDir));
    if (stored.kind !== "valid" || stored.record.id !== expectedCampaignId) return stored.kind === "valid" ? stored.record : null;
    const current = stored.record;
    // Reconcile an orphan reservation before deciding whether the remaining
    // envelope can be resumed. A reserved call may have consumed the final
    // bound before the process restarted, but its accounting must still be
    // durable and never become available twice.
    if (!resumableStopReason(current)) return current;
    if (current.reserved.agentCalls === 0 && current.reserved.estimatedTokens === 0) return current;
    const consumed = {
      agentCalls: current.consumed.agentCalls + current.reserved.agentCalls,
      estimatedTokens: current.consumed.estimatedTokens + current.reserved.estimatedTokens,
      elapsedMs: current.consumed.elapsedMs,
    };
    const zero: CoverageCampaignCounters = { agentCalls: 0, estimatedTokens: 0, elapsedMs: 0 };
    const next = {
      ...current,
      consumed,
      reserved: zero,
      remaining: remainingFor(current.envelope, consumed, zero),
      updatedAt: nowIso(now),
    };
    await writeRecord(wikiDir, next);
    return next;
  });
}

/** Resume the same stopped record after an explicit, successful confirmation. */
export async function resumeCoverageCampaign(
  wikiDir: string,
  expectedCampaignId: string,
  now = Date.now(),
): Promise<CoverageCampaignRecord | null> {
  return withCrossProcessLock(coverageCampaignLockDir(wikiDir), async () => {
    const stored = await readStored(coverageCampaignPath(wikiDir));
    if (stored.kind !== "valid" || stored.record.id !== expectedCampaignId) return null;
    const current = stored.record;
    // This is a one-shot stopped-to-running CAS. A second confirmation, a
    // fresh launch, or Stop winning the race must fail closed rather than
    // installing another supervisor for the already-resumed identity.
    if (!isCoverageCampaignResumable(current)) return null;
    const consumed = {
      agentCalls: current.consumed.agentCalls + current.reserved.agentCalls,
      estimatedTokens: current.consumed.estimatedTokens + current.reserved.estimatedTokens,
      elapsedMs: current.consumed.elapsedMs,
    };
    const zero: CoverageCampaignCounters = { agentCalls: 0, estimatedTokens: 0, elapsedMs: 0 };
    const remaining = remainingFor(current.envelope, consumed, zero);
    if (!(remaining.agentCalls > 0 && remaining.estimatedTokens > 0 && remaining.elapsedMs > 0)) return null;
    const timestamp = nowIso(now);
    const next: CoverageCampaignRecord = {
      ...current,
      status: "running",
      stopReason: null,
      stoppedAt: null,
      activeStartedAt: timestamp,
      consumed,
      reserved: zero,
      remaining,
      updatedAt: timestamp,
    };
    await writeRecord(wikiDir, next);
    return next;
  });
}
/** Approval is the explicit human gate that reactivates a waiting campaign. */
export async function resumeCoverageCampaignForApproval(
  wikiDir: string,
  now = Date.now(),
  expectedCampaignId?: string,
): Promise<CoverageCampaignRecord | null> {
  return updateCoverageCampaign(wikiDir, (record) =>
    (expectedCampaignId && record.id !== expectedCampaignId) || record.status !== "waiting-review"
      ? record
      : { ...record, status: "running", updatedAt: nowIso(now), stopReason: null },
  );
}

export type CoverageCampaignReservationResult =
  | { ok: true; record: CoverageCampaignRecord; reservedTokens: number }
  | {
      ok: false;
      reason: "not-active" | "call-limit" | "token-limit" | "time-limit";
      record: CoverageCampaignRecord | null;
    };

/**
 * Atomically reserve one future Agent call before invoking the provider. The
 * reservation is the hard race boundary: concurrent generation cannot overshoot
 * calls or estimated tokens.
 */
export async function reserveCoverageCampaignCall(input: {
  wikiDir: string;
  campaignId: string;
  estimatedTokens: number;
  now?: number;
}): Promise<CoverageCampaignReservationResult> {
  const now = input.now ?? Date.now();
  if (!Number.isSafeInteger(input.estimatedTokens) || input.estimatedTokens <= 0) {
    return { ok: false, reason: "token-limit", record: null };
  }
  return withCrossProcessLock(coverageCampaignLockDir(input.wikiDir), async () => {
    const stored = await readStored(coverageCampaignPath(input.wikiDir));
    if (stored.kind !== "valid" || stored.record.id !== input.campaignId) {
      return { ok: false, reason: "not-active", record: null };
    }
    const record = stored.record;
    if (record.status !== "running") {
      return { ok: false, reason: "not-active", record };
    }
    const elapsed = activeElapsedFor(record, now);
    const withElapsed = {
      ...record,
      activeStartedAt: elapsed >= record.envelope.elapsedMs ? null : nowIso(now),
      consumed: { ...record.consumed, elapsedMs: elapsed },
    };
    const callRemaining = record.envelope.agentCalls - record.consumed.agentCalls - record.reserved.agentCalls;
    const tokenRemaining =
      record.envelope.estimatedTokens - record.consumed.estimatedTokens - record.reserved.estimatedTokens;
    let reason: "call-limit" | "token-limit" | "time-limit" | null = null;
    if (elapsed >= record.envelope.elapsedMs) reason = "time-limit";
    else if (callRemaining < 1) reason = "call-limit";
    else if (input.estimatedTokens > tokenRemaining) reason = "token-limit";
    if (reason) {
      const stopped = {
        ...withElapsed,
        status: "stopped" as const,
        stopReason: reason,
        stoppedAt: nowIso(now),
        updatedAt: nowIso(now),
        activeStartedAt: null,
        remaining: remainingFor(withElapsed.envelope, withElapsed.consumed, withElapsed.reserved),
      };
      await writeRecord(input.wikiDir, stopped);
      return { ok: false, reason, record: stopped };
    }
    const reserved = {
      ...record.reserved,
      agentCalls: record.reserved.agentCalls + 1,
      estimatedTokens: record.reserved.estimatedTokens + input.estimatedTokens,
    };
    const next = {
      ...withElapsed,
      reserved,
      remaining: remainingFor(withElapsed.envelope, withElapsed.consumed, reserved),
      updatedAt: nowIso(now),
    };
    await writeRecord(input.wikiDir, next);
    return { ok: true, record: next, reservedTokens: input.estimatedTokens };
  });
}

export type CoverageCampaignSettlementResult = {
  record: CoverageCampaignRecord | null;
  crossedLimit: CoverageCampaignStopReason | null;
};

/** Settle a reservation with provider usage or a deterministic text estimate. */
export async function settleCoverageCampaignCall(input: {
  wikiDir: string;
  campaignId: string;
  reservedTokens: number;
  actualTokens: number;
  durationMs: number;
  now?: number;
}): Promise<CoverageCampaignSettlementResult> {
  const now = input.now ?? Date.now();
  return withCrossProcessLock(coverageCampaignLockDir(input.wikiDir), async () => {
    const stored = await readStored(coverageCampaignPath(input.wikiDir));
    if (stored.kind !== "valid" || stored.record.id !== input.campaignId) {
      return { record: null, crossedLimit: null };
    }
    const current = stored.record;
    const actualTokens = Math.max(0, Math.ceil(input.actualTokens));

    const reservedTokens = Math.max(0, Math.ceil(input.reservedTokens));
    const consumed = {
      agentCalls: current.consumed.agentCalls + 1,
      estimatedTokens: current.consumed.estimatedTokens + actualTokens,
      // Snapshot only the current active interval; concurrent calls never add
      // provider duration to campaign wall-clock twice.
      elapsedMs: current.status === "stopped" ? current.consumed.elapsedMs : activeElapsedFor(current, now),
    };
    const reserved = {
      ...current.reserved,
      agentCalls: Math.max(0, current.reserved.agentCalls - 1),
      estimatedTokens: Math.max(0, current.reserved.estimatedTokens - reservedTokens),
    };
    const crossedLimit =
      consumed.agentCalls > current.envelope.agentCalls
        ? "call-limit"
        : consumed.estimatedTokens > current.envelope.estimatedTokens
          ? "token-limit"
          : consumed.elapsedMs > current.envelope.elapsedMs
            ? "time-limit"
            : null;
    const newlyCrossedLimit = current.status === "stopped" ? null : crossedLimit;
    const timestamp = nowIso(now);
    const next: CoverageCampaignRecord = {
      ...current,
      consumed,
      reserved,
      remaining: remainingFor(current.envelope, consumed, reserved),
      activeStartedAt: newlyCrossedLimit || current.status === "stopped" ? null : nowIso(now),
      status: newlyCrossedLimit ? "stopped" : current.status,
      stopReason: current.stopReason ?? newlyCrossedLimit,
      stoppedAt: current.stoppedAt ?? (newlyCrossedLimit ? timestamp : null),
      updatedAt: timestamp,
    };
    await writeRecord(input.wikiDir, next);
    return { record: next, crossedLimit: newlyCrossedLimit };
  });
}

/** Test/helper seam for deterministic remaining counters. */
export function coverageCampaignRemaining(
  envelope: CoverageCampaignCounters,
  consumed: CoverageCampaignCounters,
  reserved: CoverageCampaignCounters,
): CoverageCampaignCounters {
  return remainingFor(envelope, consumed, reserved);
}
