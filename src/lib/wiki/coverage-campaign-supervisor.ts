/** Durable Coverage campaign supervisor (COD-186).
 *
 * The supervisor is the only layer allowed to compose the durable campaign
 * record with Planning lifecycle operations. The process registry is placed on
 * globalThis because Next route bundles and hot reload can create more than one
 * module instance; a durable active record with no matching handle is therefore
 * recovered as stopped rather than resumed.
 */

import { createHash } from "node:crypto";
import { resolve } from "node:path";
import {
  approveOutlineWithBacklog,
  cancelOutlineWithThroughput,
  startPlanning,
  type PlanningResult,
} from "./planning-ops";
import { getState, resetState, type OutlineState } from "./outline-state";
import { buildCoverageGraph, type CoverageGraph } from "./coverage";
import { isTerminal } from "./outline-phase";
import {
  updateProposalBacklogStatus,
} from "./proposal-backlog";
import {
  createCoverageCampaign,
  isCoverageCampaignResumable,
  prepareCoverageCampaignResume as prepareStoredCampaignResume,
  resumeCoverageCampaign as resumeStoredCampaign,
  isCoverageCampaignActive,
  readCoverageCampaign,
  refreshCoverageCampaign,
  resumeCoverageCampaignForApproval,
  stopCoverageCampaign,
  incrementCoverageCampaignStaleRequeued,
  updateCoverageCampaign,
  type CoverageCampaignCounters,
  type CoverageCampaignRecord,
  type CoverageCampaignStopReason,
  CoverageCampaignStoreError,
} from "./coverage-campaign-store";
import {
  refreshCampaignProposalQueue,
  requeueCampaignEntriesOnStop,
  type CampaignProposalQueueSnapshot,
} from "./coverage-campaign-proposals";
import {
  refillCoverageCampaignQueue,
  type CoverageCampaignRefillResult,
} from "./coverage-campaign-refill";

const DEFAULT_POLL_MS = 500;
export const COVERAGE_CAMPAIGN_MAX_TIMER_MS = 2_147_000_000;
const REGISTRY_KEY = Symbol.for("codewiki.coverage-campaign.supervisors");

type Timer = ReturnType<typeof setTimeout>;

type Registry = Map<string, CampaignHandle>;

type GlobalWithCampaignRegistry = typeof globalThis & {
  [REGISTRY_KEY]?: Registry;
};

function registry(): Registry {
  const root = globalThis as GlobalWithCampaignRegistry;
  const existing = root[REGISTRY_KEY];
  if (existing) return existing;
  const created: Registry = new Map();
  root[REGISTRY_KEY] = created;
  return created;
}

function registryKey(wikiDir: string): string {
  return resolve(wikiDir);
}

export type CoverageCampaignSupervisorDeps = {
  startPlanning: typeof startPlanning;
  cancelPlanning: typeof cancelOutlineWithThroughput;
  updateBacklogStatus: typeof updateProposalBacklogStatus;
  buildCoverageGraph: typeof buildCoverageGraph;
  approveOutline: typeof approveOutlineWithBacklog;
  refreshQueue: typeof refreshCampaignProposalQueue;
  requeueQueueOnStop: typeof requeueCampaignEntriesOnStop;
  incrementStaleRequeued: typeof incrementCoverageCampaignStaleRequeued;
  refillCampaign: typeof refillCoverageCampaignQueue;
  getState: typeof getState;
  now: () => number;
  pollMs: number;
  setTimer: (fn: () => void, delayMs: number) => Timer;
  clearTimer: (timer: Timer) => void;
};

const defaultDeps: CoverageCampaignSupervisorDeps = {
  startPlanning,
  cancelPlanning: cancelOutlineWithThroughput,
  updateBacklogStatus: updateProposalBacklogStatus,
  buildCoverageGraph,
  approveOutline: approveOutlineWithBacklog,
  refreshQueue: refreshCampaignProposalQueue,
  requeueQueueOnStop: requeueCampaignEntriesOnStop,
  incrementStaleRequeued: incrementCoverageCampaignStaleRequeued,
  refillCampaign: refillCoverageCampaignQueue,
  getState,
  now: Date.now,
  pollMs: DEFAULT_POLL_MS,
  setTimer: (fn, delayMs) => {
    const timer = setTimeout(fn, delayMs);
    timer.unref?.();
    return timer;
  },
  clearTimer: clearTimeout,
};

type CampaignHandle = {
  key: string;
  cwd: string;
  wikiDir: string;
  campaignId: string;
  agentId: string;
  model?: string;
  effort?: string;
  scoutBudget?: number;
  pageBudget?: number;
  deps: CoverageCampaignSupervisorDeps;
  timer: Timer | null;
  deadlineTimer: Timer | null;
  busy: boolean;
  cancelIssued: boolean;
  lastSummarySignature: string | null;
  refillPromise: Promise<CoverageCampaignRefillResult> | null;
  refillController: AbortController | null;
  refillRetryAt: number;
};

export type CoverageCampaignResumePreview = {
  campaignId: string;
  stopReason: CoverageCampaignStopReason;
  remaining: CoverageCampaignCounters;
  coverage: {
    totals: CoverageGraph["report"]["totals"];
    gapCount: number;
  };
  queue: CampaignProposalQueueSnapshot["counts"];
  demotedApprovalCount: number;
  resumeToken: string;
};
export type CoverageCampaignLaunchInput = {
  cwd: string;
  wikiDir: string;
  agentId: string;
  model?: string;
  effort?: string;
  envelope: CoverageCampaignCounters;
  queueStock?: number;
  scoutBudget?: number;
  pageBudget?: number;
};

export class CoverageCampaignSupervisorError extends Error {
  constructor(
    readonly code: "bad-request" | "conflict" | "internal",
    message: string,
  ) {
    super(message);
    this.name = "CoverageCampaignSupervisorError";
  }
}

function validEnvelope(envelope: CoverageCampaignCounters): boolean {
  return (
    Number.isSafeInteger(envelope.agentCalls) &&
    envelope.agentCalls > 0 &&
    Number.isSafeInteger(envelope.estimatedTokens) &&
    envelope.estimatedTokens > 0 &&
    Number.isSafeInteger(envelope.elapsedMs) &&
    envelope.elapsedMs > 0
  );
}

function activeHandle(wikiDir: string): CampaignHandle | undefined {
  return registry().get(registryKey(wikiDir));
}

function clearHandle(handle: CampaignHandle): void {
  if (handle.timer) handle.deps.clearTimer(handle.timer);
  if (handle.deadlineTimer) handle.deps.clearTimer(handle.deadlineTimer);
  handle.refillController?.abort();
  handle.refillController = null;
  handle.refillPromise = null;
  handle.timer = null;
  handle.deadlineTimer = null;
  if (registry().get(handle.key) === handle) registry().delete(handle.key);
}
async function drainAndClearHandle(handle: CampaignHandle): Promise<void> {
  handle.refillController?.abort();
  const refill = handle.refillPromise;
  if (refill) {
    try {
      await refill;
    } catch {
      // A replacement or restart owns the durable identity now; the old
      // refill cannot be allowed to keep the process handle alive.
    }
  }
  clearHandle(handle);
}
async function claimNextBatch(handle: CampaignHandle): Promise<CoverageCampaignRecord | null> {
  return updateCoverageCampaign(handle.wikiDir, (record) => {
    if (record.id !== handle.campaignId || record.status !== "running") return record;
    return {
      ...record,
      batchesRun: record.batchesRun + 1,
      updatedAt: new Date(handle.deps.now()).toISOString(),
    };
  });
}

async function refreshQueue(handle: CampaignHandle): Promise<CampaignProposalQueueSnapshot | null> {
  try {
    const queue = await handle.deps.refreshQueue({
      cwd: handle.cwd,
      wikiDir: handle.wikiDir,
      campaignId: handle.campaignId,
    });
    if (queue.staleRequeued > 0) {
      await handle.deps.incrementStaleRequeued(
        handle.wikiDir,
        queue.staleRequeued,
        handle.deps.now(),
        handle.campaignId,
      );
    }
    return queue;
  } catch (error) {
    // Queue evidence is advisory to the supervisor loop. A transient graph or
    // source read failure must not stop a campaign or generate unreviewed work.
    console.error("[coverage-campaign] failed to refresh proposal queue:", error);
    return null;
  }
}

async function drainApproved(
  handle: CampaignHandle,
  queue: CampaignProposalQueueSnapshot,
): Promise<boolean> {
  const draftIds = new Set(handle.deps.getState(handle.cwd).draftPages.map((page) => page.id));
  const pageIds = queue.items
    .filter((item) => item.status === "approved" && draftIds.has(item.id))
    .map((item) => item.id);
  if (pageIds.length === 0) return false;
  const result = await handle.deps.approveOutline({
    cwd: handle.cwd,
    wikiDir: handle.wikiDir,
    campaignId: handle.campaignId,
    agentId: handle.agentId,
    model: handle.model,
    effort: handle.effort,
    pageIds,
  });
  if (!result.ok) {
    // A CAS/evidence conflict is handled by the next queue refresh. Do not
    // halt unrelated approved entries or turn a user review race into error.
    return false;
  }
  return true;
}
async function startRefill(
  handle: CampaignHandle,
  campaign: CoverageCampaignRecord,
  queue: CampaignProposalQueueSnapshot,
): Promise<boolean> {
  if (queue.counts.approved > 0 || queue.counts.ready >= campaign.queueStock) return false;
  if (handle.refillPromise || handle.refillRetryAt > handle.deps.now()) return true;

  const controller = new AbortController();
  handle.refillController = controller;
  const task = (async (): Promise<CoverageCampaignRefillResult> => {
    const resumed = await updateCoverageCampaign(handle.wikiDir, (record) =>
      record.id !== handle.campaignId || record.status !== "waiting-review"
        ? record
        : {
            ...record,
            status: "running",
            stopReason: null,
            updatedAt: new Date(handle.deps.now()).toISOString(),
          },
    );
    if (!resumed || resumed.id !== handle.campaignId || resumed.status !== "running") {
      return {
        kind: "idle",
        campaignId: handle.campaignId,
        reason: "aborted",
        readyCount: queue.counts.ready,
        queueStock: campaign.queueStock,
      };
    }
    return handle.deps.refillCampaign({
      cwd: handle.cwd,
      wikiDir: handle.wikiDir,
      campaignId: handle.campaignId,
      scoutBudget: handle.scoutBudget,
      pageBudget: handle.pageBudget,
      signal: controller.signal,
    });
  })();

  // Keep the promise for the entire lifecycle, including durable status
  // updates, Stop/cancel cleanup, and retry scheduling. A raw operation
  // promise is insufficient: callers stopping or replacing a campaign must
  // await every side effect before removing its fixture or installing a new
  // handle.
  const lifecycle: Promise<CoverageCampaignRefillResult> = task
    .then(async (result) => {
      if (registry().get(handle.key) !== handle) return result;
      const current = await readCoverageCampaign(handle.wikiDir);
      if (!current || current.id !== handle.campaignId) return result;
      if (result.kind === "limit") {
        // This callback is already running inside the refill lifecycle. The
        // narrow flag avoids awaiting this same promise while still making
        // the durable limit Stop happen before cancel/requeue cleanup.
        await stopExecution(
          {
            cwd: handle.cwd,
            wikiDir: handle.wikiDir,
            reason: result.reason,
            expectedCampaignId: handle.campaignId,
          },
          handle.deps,
          false,
          true,
        );
        return result;
      }
      if (result.kind === "error") {
        handle.refillRetryAt = handle.deps.now() + 2_000;
        return result;
      }
      if (result.kind === "idle" && result.reason !== "aborted" && result.reason !== "approved") {
        handle.refillRetryAt = handle.deps.now() + 2_000;
        await updateCoverageCampaign(handle.wikiDir, (record) =>
          record.id !== handle.campaignId || record.status !== "running"
            ? record
            : {
                ...record,
                status: "waiting-review",
                updatedAt: new Date(handle.deps.now()).toISOString(),
              },
        );
      } else if (result.kind === "refilled") {
        handle.refillRetryAt = 0;
      }
      return result;
    })
    .catch((error): CoverageCampaignRefillResult => {
      if (registry().get(handle.key) === handle) {
        console.error("[coverage-campaign] refill failed:", error);
        handle.refillRetryAt = handle.deps.now() + 2_000;
      }
      return {
        kind: "error",
        campaignId: handle.campaignId,
        message: error instanceof Error ? error.message : "Campaign refill failed.",
      };
    })
    .finally(() => {
      if (registry().get(handle.key) !== handle) return;
      handle.refillPromise = null;
      handle.refillController = null;
      schedule(handle, 0);
    });
  handle.refillPromise = lifecycle;
  return true;
}

async function stopExecution(
  input: { cwd: string; wikiDir: string; reason: CoverageCampaignStopReason; expectedCampaignId?: string },
  deps: CoverageCampaignSupervisorDeps,
  forceCancel = false,
  skipRefillDrain = false,
): Promise<CoverageCampaignRecord | null> {
  const current = await readCoverageCampaign(input.wikiDir);
  if (!current) return null;
  if (input.expectedCampaignId && current.id !== input.expectedCampaignId) return current;

  // Durable Stop is the first mutation. Refill abort/drain happens only after
  // the record is terminal, so no asynchronous lane can observe an active
  // campaign while Stop is waiting for provider cleanup.
  const alreadyStopped = current.status === "stopped";
  const stopped = alreadyStopped
    ? current
    : await stopCoverageCampaign(input.wikiDir, input.reason, deps.now(), input.expectedCampaignId);
  if (input.expectedCampaignId && (!stopped || stopped.id !== input.expectedCampaignId)) return stopped;

  if (!skipRefillDrain) {
    const active = activeHandle(input.wikiDir);
    if (active && (!input.expectedCampaignId || active.campaignId === input.expectedCampaignId)) {
      active.refillController?.abort();
      const refill = active.refillPromise;
      if (refill) {
        try {
          await refill;
        } catch {
          // Durable Stop remains authoritative even when refill cleanup reports
          // an adapter/provider error.
        }
      }
    }
  }

  const state = deps.getState(input.cwd);
  const rollbackIds = state.batch
    .filter((page) => page.status === "queued" || page.status === "running" || page.status === "failed")
    .map((page) => page.id);
  if (!alreadyStopped || forceCancel) {
    try {
      await deps.cancelPlanning({ cwd: input.cwd, wikiDir: input.wikiDir });
    } catch (error) {
      console.error("[coverage-campaign] failed to cancel Planning:", error);
    }
  }
  if (rollbackIds.length > 0) {
    try {
      await deps.updateBacklogStatus(input.wikiDir, rollbackIds, "ready");
    } catch (error) {
      console.error("[coverage-campaign] failed to return proposals to ready:", error);
    }
  }
  try {
    await deps.requeueQueueOnStop(input.wikiDir, input.expectedCampaignId);
  } catch (error) {
    console.error("[coverage-campaign] failed to return queue proposals to ready:", error);
  }
  // A lifecycle-internal limit Stop must not clear its own full promise. Its
  // finally handler will release it, and a later tick can clear the stopped
  // process handle. External Stop has already drained before reaching here.
  if (!skipRefillDrain) {
    const handle = activeHandle(input.wikiDir);
    if (handle && (!input.expectedCampaignId || handle.campaignId === input.expectedCampaignId)) {
      clearHandle(handle);
    }
  }
  return stopped;
}
async function startNextBatch(handle: CampaignHandle): Promise<void> {
  // Claim the batch and increment its durable counter under the same lock as
  // Stop. A Stop that wins first leaves no running claim to launch.
  const claimed = await claimNextBatch(handle);
  if (!claimed || claimed.id !== handle.campaignId || claimed.status !== "running") return;
  // Stop may win immediately after the durable claim. Re-read before handing
  // control to Planning; the campaign id/status is part of the launch seam.
  const current = await readCoverageCampaign(handle.wikiDir);
  if (!current || current.id !== handle.campaignId || current.status !== "running") return;
  const result: PlanningResult = await handle.deps.startPlanning({
    cwd: handle.cwd,
    wikiDir: handle.wikiDir,
    campaignId: handle.campaignId,
    agentId: handle.agentId,
    model: handle.model,
    effort: handle.effort,
    intent: { kind: "coverage" },
    scoutBudget: handle.scoutBudget,
    pageBudget: handle.pageBudget,
  });
  if (!result.ok) {
    await stopExecution(
      {
        cwd: handle.cwd,
        wikiDir: handle.wikiDir,
        reason: "planning-error",
        expectedCampaignId: handle.campaignId,
      },
      handle.deps,
    );
  }
}

function summarySignature(state: OutlineState): string {
  return `${state.updatedAt}:${state.outcome?.kind ?? "complete"}`;
}

async function tick(handle: CampaignHandle): Promise<void> {
  if (handle.busy || registry().get(handle.key) !== handle) return;
  handle.busy = true;
  try {
    let campaign = await readCoverageCampaign(handle.wikiDir);
    if (!campaign) {
      await drainAndClearHandle(handle);
      return;
    }
    if (campaign.id !== handle.campaignId) {
      // A stale process handle must never drive or stop a replacement
      // campaign that owns this wiki directory now.
      await drainAndClearHandle(handle);
      return;
    }
    let queue = campaign.status === "stopped" ? null : await refreshQueue(handle);
    // Evidence refresh can cross a deadline or lose a Stop race. Never act on
    // the pre-refresh snapshot after that asynchronous boundary.
    const refreshedCampaign = await readCoverageCampaign(handle.wikiDir);
    if (!refreshedCampaign) {
      await drainAndClearHandle(handle);
      return;
    }
    if (refreshedCampaign.id !== handle.campaignId) {
      await drainAndClearHandle(handle);
      return;
    }
    campaign = refreshedCampaign;
    if (campaign.status === "stopped") queue = null;
    const state = handle.deps.getState(handle.cwd);
    if (campaign.status === "stopped") {
      if (!isTerminal(state.phase) && !handle.cancelIssued) {
        handle.cancelIssued = true;
        await stopExecution(
          { cwd: handle.cwd, wikiDir: handle.wikiDir, reason: campaign.stopReason ?? "cancelled", expectedCampaignId: handle.campaignId },
          handle.deps,
          true,
        );
      } else {
        await drainAndClearHandle(handle);
      }
      return;
    }
    if (state.phase === "error") {
      await stopExecution(
        { cwd: handle.cwd, wikiDir: handle.wikiDir, reason: "error", expectedCampaignId: handle.campaignId },
        handle.deps,
      );
      return;
    }
    // The queue lane may run alongside an active foreground batch. Once an
    // approval drains into batching, do not wait for the next summary before
    // restoring reviewable stock; the single-flight handle prevents duplicate
    // scout calls while generation is in progress.
    if (
      queue &&
      queue.counts.approved === 0 &&
      queue.counts.ready < campaign.queueStock &&
      state.phase === "batching"
    ) {
      if (await startRefill(handle, campaign, queue)) return;
    }
    if (state.phase === "review") {
      if (queue && queue.counts.approved > 0 && (campaign.status === "waiting-review" || campaign.status === "running")) {
        const draftIds = new Set(state.draftPages.map((page) => page.id));
        const currentApproved = queue.items.some(
          (item) => item.status === "approved" && draftIds.has(item.id),
        );
        if (!currentApproved) {
          // The durable queue outlived this ephemeral review (for example a
          // queue approval arrived while another review was displayed). Drop
          // only the ephemeral draft and let campaign-approved selection load
          // the correct batch; backlog entries remain durable and reviewed.
          resetState(handle.cwd);
          await startNextBatch(handle);
          return;
        }
        if (campaign.status === "waiting-review") {
          await resumeCoverageCampaignForApproval(handle.wikiDir, handle.deps.now(), handle.campaignId);
        }
        await drainApproved(handle, queue);
        return;
      }
      if (queue && queue.counts.approved === 0 && queue.counts.ready < campaign.queueStock) {
        if (await startRefill(handle, campaign, queue)) return;
      }
      if (!queue || (queue.counts.approved === 0 && queue.counts.generating === 0)) {
        if (campaign.status === "running") {
          await updateCoverageCampaign(handle.wikiDir, (record) =>
            record.id !== handle.campaignId || record.status !== "running"
              ? record
              : {
                  ...record,
                  status: "waiting-review",
                  updatedAt: new Date(handle.deps.now()).toISOString(),
                },
          );
        }
        return;
      }
      return;
    }
    if (
      campaign.status === "waiting-review" &&
      state.phase === "batching"
    ) {
      await updateCoverageCampaign(handle.wikiDir, (record) =>
        record.id !== handle.campaignId || record.status !== "waiting-review"
          ? record
          : {
              ...record,
              status: "running",
              updatedAt: new Date(handle.deps.now()).toISOString(),
            },
      );
      return;
    }
    if (
      state.phase === "summary" &&
      (campaign.status === "running" || campaign.status === "waiting-review")
    ) {
      if (queue && queue.counts.approved > 0) {
        if (campaign.status === "waiting-review") {
          await resumeCoverageCampaignForApproval(handle.wikiDir, handle.deps.now(), handle.campaignId);
        }
        await startNextBatch(handle);
        return;
      }
      if (state.outcome?.kind === "no-gaps" || state.outcome?.kind === "no-proposals") {
        await stopExecution(
          { cwd: handle.cwd, wikiDir: handle.wikiDir, reason: "no-work", expectedCampaignId: handle.campaignId },
          handle.deps,
        );
        return;
      }
      if (queue && queue.counts.approved === 0 && queue.counts.ready < campaign.queueStock) {
        if (await startRefill(handle, campaign, queue)) return;
      }
      if (queue && queue.counts.ready > 0 && queue.counts.generating === 0) {
        await updateCoverageCampaign(handle.wikiDir, (record) =>
          record.id !== handle.campaignId || record.status !== "running"
            ? record
            : {
                ...record,
                status: "waiting-review",
                updatedAt: new Date(handle.deps.now()).toISOString(),
              },
        );
        return;
      }
      const signature = summarySignature(state);
      if (signature !== handle.lastSummarySignature) {
        handle.lastSummarySignature = signature;
        await startNextBatch(handle);
      }
    }
  } finally {
    handle.busy = false;
  }
}

function schedule(handle: CampaignHandle, delayMs = handle.deps.pollMs): void {
  if (registry().get(handle.key) !== handle || handle.timer) return;
  handle.timer = handle.deps.setTimer(() => {
    handle.timer = null;
    void tick(handle)
      .catch((error) => console.error("[coverage-campaign] tick failed:", error))
      .finally(() => schedule(handle));
  }, Math.max(0, delayMs));
}

function scheduleDeadline(handle: CampaignHandle, campaign: CoverageCampaignRecord): void {
  const deadline = handle.deps.now() + campaign.remaining.elapsedMs;
  const arm = (): void => {
    if (registry().get(handle.key) !== handle) return;
    const remaining = deadline - handle.deps.now();
    if (remaining <= 0) {
      handle.deadlineTimer = null;
      void stopExecution(
        { cwd: handle.cwd, wikiDir: handle.wikiDir, reason: "time-limit", expectedCampaignId: handle.campaignId },
        handle.deps,
      ).catch((error) => console.error("[coverage-campaign] deadline Stop failed:", error));
      return;
    }
    const delay = Math.min(COVERAGE_CAMPAIGN_MAX_TIMER_MS, remaining);
    handle.deadlineTimer = handle.deps.setTimer(() => {
      handle.deadlineTimer = null;
      arm();
    }, delay);
  };
  arm();
}

/** Recover active durable state; this never starts Planning. */
export async function inspectCoverageCampaign(input: {
  cwd: string;
  wikiDir: string;
}): Promise<CoverageCampaignRecord | null> {
  const campaign = await refreshCoverageCampaign(input.wikiDir);
  if (!campaign || !isCoverageCampaignActive(campaign)) return campaign;
  const handle = activeHandle(input.wikiDir);
  if (
    handle &&
    handle.campaignId === campaign.id &&
    handle.cwd === input.cwd &&
    handle.key === registryKey(input.wikiDir)
  ) {
    return campaign;
  }
  if (handle && handle.campaignId !== campaign.id) await drainAndClearHandle(handle);
  return stopCoverageCampaign(input.wikiDir, "application-restarted");
}

function canonicalResumeValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return `[${value.map(canonicalResumeValue).join(",")}]`;
  if (typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalResumeValue(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function resumeTokenFor(
  campaign: CoverageCampaignRecord,
  graph: CoverageGraph,
  queue: CampaignProposalQueueSnapshot,
): string {
  const semantic = {
    campaignId: campaign.id,
    stopReason: campaign.stopReason,
    remaining: campaign.remaining,
    coverage: {
      totals: graph.report.totals,
      gaps: graph.report.gaps.map((gap) => ({
        path: gap.path,
        tier: gap.tier,
        degree: gap.degree,
        areaId: gap.area?.id ?? null,
      })),
    },
    queue: queue.items
      .map((item) => ({ id: item.id, status: item.status, reviewHash: item.reviewHash }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
  return createHash("sha256").update(canonicalResumeValue(semantic)).digest("hex");
}

async function refreshStoppedQueueForResume(
  input: { cwd: string; wikiDir: string; campaignId: string },
  deps: CoverageCampaignSupervisorDeps,
): Promise<CampaignProposalQueueSnapshot> {
  const queue = await deps.refreshQueue({ ...input, allowStopped: true });
  if (queue.staleRequeued > 0) {
    await deps.incrementStaleRequeued(
      input.wikiDir,
      queue.staleRequeued,
      deps.now(),
      input.campaignId,
      true,
    );
  }
  return queue;
}

/** Prepare a stopped campaign for explicit Resume without resolving an Agent. */
export async function prepareCoverageCampaignResume(
  input: { cwd: string; wikiDir: string; campaignId: string },
  injected?: Partial<CoverageCampaignSupervisorDeps>,
): Promise<{ campaign: CoverageCampaignRecord; preview: CoverageCampaignResumePreview }> {
  const deps = { ...defaultDeps, ...injected };
  const prepared = await prepareStoredCampaignResume(input.wikiDir, input.campaignId, deps.now());
  if (!prepared || prepared.id !== input.campaignId || prepared.status !== "stopped") {
    throw new CoverageCampaignSupervisorError("conflict", "Coverage campaign is no longer resumable.");
  }
  if (!isCoverageCampaignResumable(prepared)) {
    throw new CoverageCampaignSupervisorError("conflict", "Coverage campaign is not resumable with its remaining bounds.");
  }
  const queue = await refreshStoppedQueueForResume(input, deps);
  const campaign = await readCoverageCampaign(input.wikiDir);
  if (!campaign || campaign.id !== input.campaignId || campaign.status !== "stopped" || !isCoverageCampaignResumable(campaign)) {
    throw new CoverageCampaignSupervisorError("conflict", "Coverage campaign changed while preparing Resume.");
  }
  const graph = await deps.buildCoverageGraph({ cwd: input.cwd, wikiDir: input.wikiDir });
  const resumeToken = resumeTokenFor(campaign, graph, queue);
  return {
    campaign,
    preview: {
      campaignId: campaign.id,
      stopReason: campaign.stopReason as CoverageCampaignStopReason,
      remaining: campaign.remaining,
      coverage: { totals: graph.report.totals, gapCount: graph.report.gaps.length },
      queue: queue.counts,
      demotedApprovalCount: queue.demotedApprovals ?? 0,
      resumeToken,
    },
  };
}

async function installCampaignSupervisor(
  input: { cwd: string; wikiDir: string },
  campaign: CoverageCampaignRecord,
  deps: CoverageCampaignSupervisorDeps,
): Promise<CoverageCampaignRecord> {
  const old = activeHandle(input.wikiDir);
  if (old) await drainAndClearHandle(old);
  const handle: CampaignHandle = {
    key: registryKey(input.wikiDir),
    cwd: input.cwd,
    wikiDir: input.wikiDir,
    campaignId: campaign.id,
    agentId: campaign.agentId,
    model: campaign.model ?? undefined,
    effort: campaign.effort ?? undefined,
    scoutBudget: undefined,
    pageBudget: undefined,
    deps,
    timer: null,
    deadlineTimer: null,
    busy: false,
    cancelIssued: false,
    lastSummarySignature: null,
    refillPromise: null,
    refillController: null,
    refillRetryAt: 0,
  };
  registry().set(handle.key, handle);
  scheduleDeadline(handle, campaign);
  try {
    await startNextBatch(handle);
  } catch (error) {
    await stopExecution({ cwd: input.cwd, wikiDir: input.wikiDir, reason: "planning-error", expectedCampaignId: campaign.id }, deps);
    throw new CoverageCampaignSupervisorError(
      "internal",
      error instanceof Error ? error.message : "Coverage campaign Resume failed",
    );
  }
  await tick(handle);
  schedule(handle);
  return (await readCoverageCampaign(input.wikiDir)) ?? campaign;
}

/** Confirm a semantic Resume token, resume the same record, then install its supervisor. */
export async function confirmCoverageCampaignResume(
  input: { cwd: string; wikiDir: string; campaignId: string; resumeToken: string },
  injected?: Partial<CoverageCampaignSupervisorDeps>,
): Promise<CoverageCampaignRecord> {
  const deps = { ...defaultDeps, ...injected };
  const prepared = await prepareCoverageCampaignResume(input, deps);
  if (prepared.preview.resumeToken !== input.resumeToken) {
    throw new CoverageCampaignSupervisorError("conflict", "Resume preview is stale. Prepare Resume again.");
  }
  const active = activeHandle(input.wikiDir);
  if (active) await drainAndClearHandle(active);
  const resumed = await resumeStoredCampaign(input.wikiDir, input.campaignId, deps.now());
  if (!resumed || resumed.id !== input.campaignId || resumed.status !== "running") {
    throw new CoverageCampaignSupervisorError("conflict", "Coverage campaign changed before Resume confirmation.");
  }
  return installCampaignSupervisor({ cwd: input.cwd, wikiDir: input.wikiDir }, resumed, deps);
}
/** Launch the first gated Coverage Planning batch and install one supervisor. */
export async function launchCoverageCampaign(
  input: CoverageCampaignLaunchInput,
  injected?: Partial<CoverageCampaignSupervisorDeps>,
): Promise<CoverageCampaignRecord> {
  if (!input.agentId.trim()) {
    throw new CoverageCampaignSupervisorError("bad-request", "agentId is required");
  }
  if (!validEnvelope(input.envelope)) {
    throw new CoverageCampaignSupervisorError(
      "bad-request",
      "agentCalls, estimatedTokens, and elapsedMs must be positive integers",
    );
  }
  if (input.queueStock !== undefined && (!Number.isSafeInteger(input.queueStock) || input.queueStock <= 0)) {
    throw new CoverageCampaignSupervisorError("bad-request", "queueStock must be a positive integer");
  }
  const deps = { ...defaultDeps, ...injected };
  // Launch never repairs an orphan active record. Only GET/inspect performs
  // restart recovery; a second launch must remain a singleton conflict.
  const existing = await readCoverageCampaign(input.wikiDir);
  if (isCoverageCampaignActive(existing)) {
    throw new CoverageCampaignSupervisorError("conflict", "A Coverage campaign is already active");
  }
  // A durable Stop may have happened outside this process. Drain any old
  // refill before installing a replacement handle for the same wiki dir.
  const orphan = activeHandle(input.wikiDir);
  if (orphan) await drainAndClearHandle(orphan);
  let campaign: CoverageCampaignRecord;
  try {
    campaign = await createCoverageCampaign(input.wikiDir, {
      id: `campaign-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      agentId: input.agentId,
      model: input.model ?? null,
      effort: input.effort ?? null,
      envelope: input.envelope,
      queueStock: input.queueStock,
      now: deps.now(),
    });
  } catch (error) {
    if (error instanceof CoverageCampaignStoreError && error.code === "active") {
      throw new CoverageCampaignSupervisorError("conflict", error.message);
    }
    throw new CoverageCampaignSupervisorError(
      "internal",
      error instanceof Error ? error.message : "Could not create Coverage campaign",
    );
  }
  const handle: CampaignHandle = {
    key: registryKey(input.wikiDir),
    cwd: input.cwd,
    wikiDir: input.wikiDir,
    campaignId: campaign.id,
    agentId: input.agentId,
    model: input.model,
    effort: input.effort,
    scoutBudget: input.scoutBudget,
    pageBudget: input.pageBudget,
    deps,
    timer: null,
    deadlineTimer: null,
    busy: false,
    cancelIssued: false,
    lastSummarySignature: null,
    refillPromise: null,
    refillController: null,
    refillRetryAt: 0,
  };
  registry().set(handle.key, handle);
  scheduleDeadline(handle, campaign);
  try {
    await startNextBatch(handle);
  } catch (error) {
    await stopExecution({ cwd: input.cwd, wikiDir: input.wikiDir, reason: "planning-error", expectedCampaignId: campaign.id }, deps);
    throw new CoverageCampaignSupervisorError(
      "internal",
      error instanceof Error ? error.message : "Coverage campaign start failed",
    );
  }
  await tick(handle);
  schedule(handle);
  return (await readCoverageCampaign(input.wikiDir)) ?? campaign;
}

/** Stop durable state first, then abort Planning and return unfinished ids to ready. */
export async function stopCoverageCampaignExecution(input: {
  cwd: string;
  wikiDir: string;
  reason?: CoverageCampaignStopReason;
}): Promise<CoverageCampaignRecord | null> {
  const handle = activeHandle(input.wikiDir);
  return stopExecution(
    { ...input, reason: input.reason ?? "cancelled", expectedCampaignId: handle?.campaignId },
    handle?.deps ?? defaultDeps,
  );
}

/** Approval is the explicit resume edge from the review gate. */
export async function markCoverageCampaignApproved(wikiDir: string): Promise<CoverageCampaignRecord | null> {
  return resumeCoverageCampaignForApproval(wikiDir);
}

/** Wake the process-local supervisor after a queue approval. */
export async function wakeCoverageCampaignSupervisor(wikiDir: string): Promise<void> {
  const handle = activeHandle(wikiDir);
  if (!handle) return;
  // An explicit queue mutation is a new eligibility observation; do not let a
  // prior no-eligible cooldown delay the approval/decline wake path.
  handle.refillRetryAt = 0;
  if (handle.busy) return;
  if (handle.timer) {
    handle.deps.clearTimer(handle.timer);
    handle.timer = null;
  }
  await tick(handle);
  schedule(handle);
}
/** Test seam: drive one supervisor observation without waiting for a timer. */
export async function runCoverageCampaignTickForTests(wikiDir: string): Promise<void> {
  const handle = activeHandle(wikiDir);
  if (handle) await tick(handle);
}

/** Test seam: await every in-flight refill side effect before removing handles. */
export async function drainCoverageCampaignSupervisorsForTests(): Promise<void> {
  const handles = Array.from(registry().values());
  await Promise.all(handles.map((handle) => drainAndClearHandle(handle)));
}

/** Test seam: remove process handles without touching durable records. */
export async function clearCoverageCampaignSupervisorsForTests(): Promise<void> {
  await drainCoverageCampaignSupervisorsForTests();
}
