import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearOutlineStates,
  getState,
  patchState,
  transitionPhase,
  type BatchPageState,
  type BatchPageStatus,
  type DraftPage,
} from "./outline-state";
import { ok } from "./planning-result";
import type { CampaignProposalQueueSnapshot } from "./coverage-campaign-proposals";
import type { CoverageCampaignRefillResult } from "./coverage-campaign-refill";
import type { CoverageGraph } from "./coverage";
import { createCoverageCampaign, readCoverageCampaign, stopCoverageCampaign, reserveCoverageCampaignCall, settleCoverageCampaignCall } from "./coverage-campaign-store";
import {
  clearCoverageCampaignSupervisorsForTests,
  COVERAGE_CAMPAIGN_MAX_TIMER_MS,
  inspectCoverageCampaign,
  launchCoverageCampaign,
  prepareCoverageCampaignResume,
  confirmCoverageCampaignResume,
  markCoverageCampaignApproved,
  runCoverageCampaignTickForTests,
  stopCoverageCampaignExecution,
  type CoverageCampaignSupervisorDeps,
} from "./coverage-campaign-supervisor";


type Fixture = {
  cwd: string;
  wikiDir: string;
  deps: Partial<CoverageCampaignSupervisorDeps>;
  startPlanning: ReturnType<typeof vi.fn>;
  cancelPlanning: ReturnType<typeof vi.fn>;
  updateBacklogStatus: ReturnType<typeof vi.fn>;
  refillCampaign: ReturnType<typeof vi.fn>;
  timerCallbacks: Array<() => void>;
  timerDelays: number[];
  clock: { value: number };
};

const roots: string[] = [];

async function fixture(): Promise<Fixture> {
  const cwd = await mkdtemp(join(tmpdir(), "codewiki-campaign-supervisor-"));
  roots.push(cwd);
  const wikiDir = join(cwd, ".codewiki");
  clearOutlineStates(cwd);
  const timerCallbacks: Array<() => void> = [];
  const timerDelays: number[] = [];
  const clock = { value: Date.now() };
  const startPlanning = vi.fn(async () => {
    const state = getState(cwd);
    if (state.phase === "idle" || state.phase === "summary") {
      expect(transitionPhase(cwd, "surveying")).toBe(true);
    }
    if (getState(cwd).phase === "surveying") {
      expect(transitionPhase(cwd, "outlining")).toBe(true);
    }
    if (getState(cwd).phase === "outlining") {
      expect(transitionPhase(cwd, "review")).toBe(true);
    }
    return ok(cwd);
  });
  const cancelPlanning = vi.fn(async () => ok(cwd));
  const updateBacklogStatus = vi.fn(async () => undefined);
  const refillCampaign = vi.fn(async ({ campaignId }: { campaignId: string }) => ({
    kind: "idle" as const,
    campaignId,
    reason: "no-eligible" as const,
    readyCount: 0,
    queueStock: 16,
  }));
  const deps: Partial<CoverageCampaignSupervisorDeps> = {
    startPlanning,
    cancelPlanning,
    updateBacklogStatus,
    refillCampaign,
    refreshQueue: vi.fn(async () => queueSnapshot(
      Array.from({ length: 16 }, (_, index) => queueItem("stock-" + index, "ready")),
    )),
    getState,
    now: () => clock.value,
    pollMs: 60_000,
    setTimer: (fn, delayMs) => {
      timerCallbacks.push(fn);
      timerDelays.push(delayMs);
      const timer = setTimeout(() => undefined, 60_000);
      (timer as unknown as { unref?: () => void }).unref?.();
      return timer;
    },
    clearTimer: (timer) => clearTimeout(timer),
  };
  return {
    cwd,
    wikiDir,
    deps,
    startPlanning,
    cancelPlanning,
    updateBacklogStatus,
    refillCampaign,
    timerCallbacks,
    timerDelays,
    clock,
  };
}

function batchPage(id: string, status: BatchPageStatus): BatchPageState {
  return {
    id,
    title: id,
    type: "module",
    topic: id,
    status,
    stdout: "",
    attempts: 0,
  };
}
function draftPage(id: string): DraftPage {
  return {
    id,
    origin: "agent",
    title: id,
    type: "flow",
    purpose: id,
    topic: id,
    candidate_references: [],
    evidence: {
      sourceSliceIds: [`slice:${id}`],
      targetFiles: [`${id}.ts`],
      nearbyPageIds: [],
      areaIds: [],
      handoffs: [],
      evidenceHash: id,
      noveltyMatches: [],
    },
  };
}
function queueItem(
  id: string,
  status: CampaignProposalQueueSnapshot["items"][number]["status"],
): CampaignProposalQueueSnapshot["items"][number] {
  return {
    id,
    title: id,
    type: "flow",
    status,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    reviewHash: "a".repeat(64),
    purpose: id,
    topic: id,
    candidateReferences: [{ kind: "file" as const, path: `${id}.ts` }],
    areaFiles: [],
    targetFiles: [`${id}.ts`],
    sourceSliceIds: [`slice:${id}`],
    evidence: {
      sourceSliceIds: [`slice:${id}`],
      targetFiles: [`${id}.ts`],
      nearbyPageIds: [],
      areaIds: [],
      handoffs: [],
      evidenceHash: id,
      noveltyMatches: [],
    },
  };
}

function queueSnapshot(
  items: CampaignProposalQueueSnapshot["items"],
  staleRequeued = 0,
): CampaignProposalQueueSnapshot {
  return {
    items,
    counts: {
      ready: items.filter((item) => item.status === "ready").length,
      approved: items.filter((item) => item.status === "approved").length,
      generating: items.filter((item) => item.status === "generating").length,
    },
    staleRequeued,
  };
}

beforeEach(async () => {
  await clearCoverageCampaignSupervisorsForTests();
});

afterEach(async () => {
  await clearCoverageCampaignSupervisorsForTests();
  clearOutlineStates();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("Coverage campaign supervisor", () => {
  it("keeps review human-gated, then chains a later terminal batch", async () => {
    const f = await fixture();
    const stock = queueSnapshot(Array.from({ length: 16 }, (_, index) => queueItem("stock-" + index, "ready")));
    const next = queueSnapshot([queueItem("next", "approved")]);
    f.deps.refreshQueue = vi.fn()
      .mockResolvedValueOnce(stock)
      .mockResolvedValueOnce(stock)
      .mockResolvedValueOnce(stock)
      .mockResolvedValueOnce(next)
      .mockResolvedValue(stock);
    const input = {
      cwd: f.cwd,
      wikiDir: f.wikiDir,
      agentId: "codex",
      envelope: { agentCalls: 4, estimatedTokens: 10_000, elapsedMs: 120_000 },
    } as const;

    const launched = await launchCoverageCampaign(input, f.deps);
    expect(launched.status).toBe("waiting-review");
    expect(f.startPlanning).toHaveBeenCalledTimes(1);

    await runCoverageCampaignTickForTests(f.wikiDir);
    expect(f.startPlanning).toHaveBeenCalledTimes(1);

    await markCoverageCampaignApproved(f.wikiDir);
    expect((await readCoverageCampaign(f.wikiDir))?.status).toBe("running");
    expect(transitionPhase(f.cwd, "batching")).toBe(true);
    await runCoverageCampaignTickForTests(f.wikiDir);
    expect(f.startPlanning).toHaveBeenCalledTimes(1);

    expect(transitionPhase(f.cwd, "summary")).toBe(true);
    await runCoverageCampaignTickForTests(f.wikiDir);
    expect(f.startPlanning).toHaveBeenCalledTimes(2);
    expect((await readCoverageCampaign(f.wikiDir))?.batchesRun).toBe(2);

    await runCoverageCampaignTickForTests(f.wikiDir);
    expect((await readCoverageCampaign(f.wikiDir))?.status).toBe("waiting-review");
  });

  it("auto-drains fresh approvals while stale entries requeue", async () => {
    const f = await fixture();
    const approveOutline = vi.fn(async () => ok(f.cwd));
    const incrementStaleRequeued = vi.fn(async () => null);
    f.deps.refreshQueue = vi.fn(async () =>
      queueSnapshot([queueItem("stale", "ready"), queueItem("fresh", "approved")], 1),
    );
    patchState(f.cwd, { draftPages: [draftPage("fresh")] });
    f.deps.approveOutline = approveOutline;
    f.deps.incrementStaleRequeued = incrementStaleRequeued;

    const launched = await launchCoverageCampaign(
      {
        cwd: f.cwd,
        wikiDir: f.wikiDir,
        agentId: "codex",
        envelope: { agentCalls: 3, estimatedTokens: 3_000, elapsedMs: 120_000 },
      },
      f.deps,
    );

    expect(approveOutline).toHaveBeenCalledWith(
      expect.objectContaining({ campaignId: launched.id, pageIds: ["fresh"] }),
    );
    expect(incrementStaleRequeued).toHaveBeenCalledWith(
      f.wikiDir,
      1,
      expect.any(Number),
      launched.id,
    );
  });

  it("waits at review when ready proposals have no approval", async () => {
    const f = await fixture();
    const approveOutline = vi.fn(async () => ok(f.cwd));
    f.deps.refreshQueue = vi.fn(async () => queueSnapshot([queueItem("ready", "ready")]));
    f.deps.approveOutline = approveOutline;

    const launched = await launchCoverageCampaign(
      {
        cwd: f.cwd,
        wikiDir: f.wikiDir,
        agentId: "codex",
        envelope: { agentCalls: 3, estimatedTokens: 3_000, elapsedMs: 120_000 },
        queueStock: 1,
      },
      f.deps,
    );

    expect(launched.status).toBe("waiting-review");
    expect(approveOutline).not.toHaveBeenCalled();
    expect(f.startPlanning).toHaveBeenCalledTimes(1);
  });

  it("starts the next gated batch when a new approval arrives after batching", async () => {
    const f = await fixture();
    let queue = queueSnapshot([queueItem("first", "approved")]);
    const approveOutline = vi.fn(async () => {
      expect(transitionPhase(f.cwd, "batching")).toBe(true);
      return ok(f.cwd);
    });
    f.deps.refreshQueue = vi.fn(async () => queue);
    f.deps.approveOutline = approveOutline;
    patchState(f.cwd, { draftPages: [draftPage("first")] });

    const launched = await launchCoverageCampaign(
      {
        cwd: f.cwd,
        wikiDir: f.wikiDir,
        agentId: "codex",
        envelope: { agentCalls: 4, estimatedTokens: 4_000, elapsedMs: 120_000 },
      },
      f.deps,
    );
    expect(launched.status).toBe("running");
    expect(approveOutline).toHaveBeenCalledTimes(1);

    expect(transitionPhase(f.cwd, "summary")).toBe(true);
    queue = queueSnapshot([queueItem("next", "approved")]);
    await runCoverageCampaignTickForTests(f.wikiDir);

    expect(f.startPlanning).toHaveBeenCalledTimes(2);
    expect((await readCoverageCampaign(f.wikiDir))?.batchesRun).toBe(2);
  });
  it("does not revive a campaign stopped while queue evidence refreshes", async () => {
    const f = await fixture();
    const approveOutline = vi.fn(async () => ok(f.cwd));
    f.deps.approveOutline = approveOutline;
    f.deps.refreshQueue = vi.fn(async () => {
      await stopCoverageCampaign(f.wikiDir, "time-limit", f.clock.value);
      return queueSnapshot([queueItem("fresh", "approved")]);
    });
    patchState(f.cwd, { draftPages: [draftPage("fresh")] });

    const result = await launchCoverageCampaign(
      {
        cwd: f.cwd,
        wikiDir: f.wikiDir,
        agentId: "codex",
        envelope: { agentCalls: 3, estimatedTokens: 3_000, elapsedMs: 120_000 },
      },
      f.deps,
    );

    expect(result.status).toBe("stopped");
    expect(result.stopReason).toBe("time-limit");
    expect(approveOutline).not.toHaveBeenCalled();
    expect(f.startPlanning).toHaveBeenCalledTimes(1);
  });

  it("resets an unrelated review draft before draining an approved queue entry", async () => {
    const f = await fixture();
    const approveOutline = vi.fn(async () => ok(f.cwd));
    f.deps.approveOutline = approveOutline;
    f.deps.refreshQueue = vi.fn(async () => queueSnapshot([queueItem("outside", "approved")]));
    patchState(f.cwd, { draftPages: [draftPage("current-review")] });

    const result = await launchCoverageCampaign(
      {
        cwd: f.cwd,
        wikiDir: f.wikiDir,
        agentId: "codex",
        envelope: { agentCalls: 3, estimatedTokens: 3_000, elapsedMs: 120_000 },
      },
      f.deps,
    );

    expect(result.status).toBe("running");
    expect(approveOutline).not.toHaveBeenCalled();
    expect(f.startPlanning).toHaveBeenCalledTimes(2);
    expect((await readCoverageCampaign(f.wikiDir))?.batchesRun).toBe(2);
  });
  it("refuses a second active campaign for the same project", async () => {
    const f = await fixture();
    const input = {
      cwd: f.cwd,
      wikiDir: f.wikiDir,
      agentId: "codex",
      envelope: { agentCalls: 2, estimatedTokens: 2_000, elapsedMs: 120_000 },
    };
    await launchCoverageCampaign(input, f.deps);
    await expect(launchCoverageCampaign(input, f.deps)).rejects.toMatchObject({ code: "conflict" });
    expect(f.startPlanning).toHaveBeenCalledTimes(1);
  });

  it("stops first, aborts active Planning, and returns unfinished proposals to ready", async () => {
    const f = await fixture();
    await launchCoverageCampaign(
      {
        cwd: f.cwd,
        wikiDir: f.wikiDir,
        agentId: "codex",
        envelope: { agentCalls: 2, estimatedTokens: 2_000, elapsedMs: 120_000 },
      },
      f.deps,
    );
    patchState(f.cwd, {
      batch: [
        batchPage("queued", "queued"),
        batchPage("running", "running"),
        batchPage("failed", "failed"),
        batchPage("done", "done"),
      ],
    });

    const stopped = await stopCoverageCampaignExecution({ cwd: f.cwd, wikiDir: f.wikiDir });
    expect(stopped?.status).toBe("stopped");
    expect(stopped?.stopReason).toBe("cancelled");
    expect(f.cancelPlanning).toHaveBeenCalledTimes(1);
    expect(f.updateBacklogStatus).toHaveBeenCalledWith(
      f.wikiDir,
      ["queued", "running", "failed"],
      "ready",
    );
    expect(f.updateBacklogStatus.mock.calls[0][1]).not.toContain("done");

    const secondStop = await stopCoverageCampaignExecution({ cwd: f.cwd, wikiDir: f.wikiDir });
    expect(secondStop?.id).toBe(stopped?.id);
    expect(f.cancelPlanning).toHaveBeenCalledTimes(1);
  });

  it("stops no-work summaries without starting another batch", async () => {
    const f = await fixture();
    const stock = queueSnapshot(Array.from({ length: 16 }, (_, index) => queueItem("stock-" + index, "ready")));
    f.deps.refreshQueue = vi.fn()
      .mockResolvedValueOnce(stock)
      .mockResolvedValue(queueSnapshot([]));
    await launchCoverageCampaign(
      {
        cwd: f.cwd,
        wikiDir: f.wikiDir,
        agentId: "codex",
        envelope: { agentCalls: 2, estimatedTokens: 2_000, elapsedMs: 120_000 },
      },
      f.deps,
    );
    await markCoverageCampaignApproved(f.wikiDir);
    expect(transitionPhase(f.cwd, "batching")).toBe(true);
    expect(transitionPhase(f.cwd, "summary")).toBe(true);
    patchState(f.cwd, { outcome: { kind: "no-proposals", gapsConsidered: 2, hiddenByDecisions: 2 } });

    await runCoverageCampaignTickForTests(f.wikiDir);
    const stopped = await readCoverageCampaign(f.wikiDir);
    expect(stopped?.status).toBe("stopped");
    expect(stopped?.stopReason).toBe("no-work");
    expect(f.startPlanning).toHaveBeenCalledTimes(1);
  });

  it("does not replace an orphan active record on launch", async () => {
    const f = await fixture();
    const existing = await createCoverageCampaign(f.wikiDir, {
      agentId: "old-codex",
      envelope: { agentCalls: 2, estimatedTokens: 2_000, elapsedMs: 120_000 },
      now: f.clock.value,
    });

    await expect(
      launchCoverageCampaign(
        {
          cwd: f.cwd,
          wikiDir: f.wikiDir,
          agentId: "new-codex",
          envelope: { agentCalls: 2, estimatedTokens: 2_000, elapsedMs: 120_000 },
        },
        f.deps,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await readCoverageCampaign(f.wikiDir))?.id).toBe(existing.id);
    expect(f.startPlanning).not.toHaveBeenCalled();
  });

  it("re-arms a deadline beyond the host timer maximum until the true deadline", async () => {
    const f = await fixture();
    const elapsedMs = COVERAGE_CAMPAIGN_MAX_TIMER_MS * 2 + 10;
    const launched = await launchCoverageCampaign(
      {
        cwd: f.cwd,
        wikiDir: f.wikiDir,
        agentId: "codex",
        envelope: { agentCalls: 2, estimatedTokens: 2_000, elapsedMs },
      },
      f.deps,
    );
    expect(f.timerDelays[0]).toBe(COVERAGE_CAMPAIGN_MAX_TIMER_MS);

    f.clock.value = Date.parse(launched.createdAt) + COVERAGE_CAMPAIGN_MAX_TIMER_MS + 1;
    f.timerCallbacks[0]();
    expect(f.timerDelays[2]).toBeGreaterThan(0);
    expect((await readCoverageCampaign(f.wikiDir))?.status).toBe("waiting-review");

    f.clock.value = Date.parse(launched.createdAt) + elapsedMs + 1;
    f.timerCallbacks[2]();
    await vi.waitFor(async () => {
      expect((await readCoverageCampaign(f.wikiDir))?.stopReason).toBe("time-limit");
    }, { timeout: 1_000 });
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  it("does not start a chained batch after Stop wins before the next claim", async () => {
    const f = await fixture();
    await launchCoverageCampaign(
      {
        cwd: f.cwd,
        wikiDir: f.wikiDir,
        agentId: "codex",
        envelope: { agentCalls: 3, estimatedTokens: 3_000, elapsedMs: 120_000 },
      },
      f.deps,
    );
    await markCoverageCampaignApproved(f.wikiDir);
    expect(transitionPhase(f.cwd, "batching")).toBe(true);
    expect(transitionPhase(f.cwd, "summary")).toBe(true);
    await stopCoverageCampaignExecution({ cwd: f.cwd, wikiDir: f.wikiDir });

    await runCoverageCampaignTickForTests(f.wikiDir);
    expect(f.startPlanning).toHaveBeenCalledTimes(1);
  });
  it("does not let an old handle stop or mutate a replacement campaign", async () => {
    const f = await fixture();
    const old = await launchCoverageCampaign(
      {
        cwd: f.cwd,
        wikiDir: f.wikiDir,
        agentId: "old-codex",
        envelope: { agentCalls: 2, estimatedTokens: 2_000, elapsedMs: 120_000 },
      },
      f.deps,
    );
    const oldDeadline = f.timerCallbacks[0];

    f.clock.value += 1;
    await stopCoverageCampaign(f.wikiDir, "cancelled", f.clock.value);
    const replacement = await createCoverageCampaign(f.wikiDir, {
      id: "replacement-campaign",
      agentId: "new-codex",
      envelope: { agentCalls: 2, estimatedTokens: 2_000, elapsedMs: 120_000 },
      now: f.clock.value,
    });
    expect(replacement.id).not.toBe(old.id);

    // The old deadline callback carries the old campaign identity. It must
    // fail closed when the durable record has already been replaced.
    f.clock.value = Date.parse(old.createdAt) + old.envelope.elapsedMs + 1;
    oldDeadline();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await readCoverageCampaign(f.wikiDir))?.id).toBe(replacement.id);
    expect((await readCoverageCampaign(f.wikiDir))?.status).toBe("running");
    expect(f.cancelPlanning).not.toHaveBeenCalled();

    // The stale poll handle is also cleared without touching the replacement.
    await runCoverageCampaignTickForTests(f.wikiDir);
    expect((await readCoverageCampaign(f.wikiDir))?.status).toBe("running");
    expect(f.cancelPlanning).not.toHaveBeenCalled();

    const recovered = await inspectCoverageCampaign({ cwd: f.cwd, wikiDir: f.wikiDir });
    expect(recovered?.id).toBe(replacement.id);
    expect(recovered?.status).toBe("stopped");
    expect(recovered?.stopReason).toBe("application-restarted");
  });
  it("marks a durable active record application-restarted without spawning work", async () => {
    const f = await fixture();
    const created = await createCoverageCampaign(f.wikiDir, {
      agentId: "codex",
      envelope: { agentCalls: 2, estimatedTokens: 2_000, elapsedMs: 120_000 },
    });

    const recovered = await inspectCoverageCampaign({ cwd: f.cwd, wikiDir: f.wikiDir });
    expect(recovered?.id).toBe(created.id);
    expect(recovered?.status).toBe("stopped");
    expect(recovered?.stopReason).toBe("application-restarted");
    expect(f.startPlanning).not.toHaveBeenCalled();
  });

  it.each(["call-limit", "token-limit", "time-limit"] as const)("stops durable campaign on refill %s", async (reason) => {
    const f = await fixture();
    f.deps.refreshQueue = vi.fn()
      .mockResolvedValueOnce(queueSnapshot([queueItem("seed", "ready")]))
      .mockResolvedValue(queueSnapshot([]));
    f.deps.refillCampaign = vi.fn(async ({ campaignId }: { campaignId: string }) => ({
      kind: "limit" as const,
      campaignId,
      reason,
    }));
    const launched = await launchCoverageCampaign(
      {
        cwd: f.cwd,
        wikiDir: f.wikiDir,
        agentId: "codex",
        queueStock: 1,
        envelope: { agentCalls: 4, estimatedTokens: 4_000, elapsedMs: 120_000 },
      },
      f.deps,
    );
    await markCoverageCampaignApproved(f.wikiDir);
    expect(transitionPhase(f.cwd, "batching")).toBe(true);
    await runCoverageCampaignTickForTests(f.wikiDir);
    await vi.waitFor(async () => {
      const current = await readCoverageCampaign(f.wikiDir);
      expect(current?.id).toBe(launched.id);
      expect(current?.status).toBe("stopped");
      expect(current?.stopReason).toBe(reason);
    }, { timeout: 1_000 });
  });
  it("does not start a refill during initial below-stock surveying", async () => {
    const f = await fixture();
    f.deps.refreshQueue = vi.fn(async () => queueSnapshot([]));
    const initialPlanning = vi.fn(async () => {
      expect(transitionPhase(f.cwd, "surveying")).toBe(true);
      return ok(f.cwd);
    });
    f.deps.startPlanning = initialPlanning;
    await launchCoverageCampaign(
      {
        cwd: f.cwd,
        wikiDir: f.wikiDir,
        agentId: "codex",
        queueStock: 16,
        envelope: { agentCalls: 2, estimatedTokens: 2_000, elapsedMs: 120_000 },
      },
      f.deps,
    );
    expect(initialPlanning).toHaveBeenCalledTimes(1);
    expect(f.refillCampaign).not.toHaveBeenCalled();
  });

  it("wakes the refill lane after approval drains into batching", async () => {
    const f = await fixture();
    const stock = queueSnapshot([queueItem("seed", "ready")]);
    const approved = queueSnapshot([queueItem("seed", "approved")]);
    const refill = f.refillCampaign;
    f.deps.refreshQueue = vi.fn()
      .mockResolvedValueOnce(stock)
      .mockResolvedValueOnce(approved)
      .mockResolvedValue(queueSnapshot([]));
    f.deps.approveOutline = vi.fn(async () => {
      expect(transitionPhase(f.cwd, "batching")).toBe(true);
      return ok(f.cwd);
    });
    patchState(f.cwd, { draftPages: [draftPage("seed")] });

    await launchCoverageCampaign(
      {
        cwd: f.cwd,
        wikiDir: f.wikiDir,
        agentId: "codex",
        queueStock: 1,
        envelope: { agentCalls: 4, estimatedTokens: 4_000, elapsedMs: 120_000 },
      },
      f.deps,
    );
    await markCoverageCampaignApproved(f.wikiDir);
    await runCoverageCampaignTickForTests(f.wikiDir);
    expect(f.deps.approveOutline).toHaveBeenCalledTimes(1);
    expect(getState(f.cwd).phase).toBe("batching");

    await runCoverageCampaignTickForTests(f.wikiDir);
    await vi.waitFor(() => expect(refill).toHaveBeenCalledTimes(1), { timeout: 1_000 });
  });

  it("keeps refill single-flight and drains it before Stop permits a replacement", async () => {
    const f = await fixture();
    const stock = queueSnapshot([queueItem("seed", "ready")]);
    const approved = queueSnapshot([queueItem("seed", "approved")]);
    const empty = queueSnapshot([]);
    f.deps.refreshQueue = vi.fn()
      .mockResolvedValueOnce(stock)
      .mockResolvedValueOnce(approved)
      .mockResolvedValue(empty);
    f.deps.approveOutline = vi.fn(async () => {
      expect(transitionPhase(f.cwd, "batching")).toBe(true);
      return ok(f.cwd);
    });
    patchState(f.cwd, { draftPages: [draftPage("seed")] });
    let aborted = false;
    let resolveRefill: ((value: CoverageCampaignRefillResult) => void) | undefined;
    const refill = vi.fn(({ campaignId, signal }: { campaignId: string; signal?: AbortSignal }) =>
      new Promise<CoverageCampaignRefillResult>((resolve) => {
        resolveRefill = resolve;
        signal?.addEventListener("abort", () => {
          aborted = true;
          resolve({ kind: "idle", campaignId, reason: "aborted", readyCount: 0, queueStock: 1 });
        }, { once: true });
      }));
    f.deps.refillCampaign = refill;

    await launchCoverageCampaign(
      {
        cwd: f.cwd,
        wikiDir: f.wikiDir,
        agentId: "codex",
        queueStock: 1,
        envelope: { agentCalls: 4, estimatedTokens: 4_000, elapsedMs: 120_000 },
      },
      f.deps,
    );
    await markCoverageCampaignApproved(f.wikiDir);
    await runCoverageCampaignTickForTests(f.wikiDir);
    await runCoverageCampaignTickForTests(f.wikiDir);
    await vi.waitFor(() => expect(refill).toHaveBeenCalledTimes(1), { timeout: 1_000 });

    // A second poll while the first refill is pending must not spend another
    // scout call.
    await runCoverageCampaignTickForTests(f.wikiDir);
    expect(refill).toHaveBeenCalledTimes(1);

    const stopped = await stopCoverageCampaignExecution({ cwd: f.cwd, wikiDir: f.wikiDir });
    expect(aborted).toBe(true);
    expect(stopped?.status).toBe("stopped");
    expect(stopped?.stopReason).toBe("cancelled");
    expect(resolveRefill).toBeDefined();

    const replacement = await createCoverageCampaign(f.wikiDir, {
      id: "replacement-after-refill",
      agentId: "new-codex",
      envelope: { agentCalls: 2, estimatedTokens: 2_000, elapsedMs: 120_000 },
    });
    expect((await readCoverageCampaign(f.wikiDir))?.id).toBe(replacement.id);
    expect((await readCoverageCampaign(f.wikiDir))?.status).toBe("running");
  });
  it("awaits delayed refill cleanup before Stop returns", async () => {
    const f = await fixture();
    const seed = queueSnapshot([queueItem("seed", "ready")]);
    const approved = queueSnapshot([queueItem("seed", "approved")]);
    f.deps.refreshQueue = vi.fn()
      .mockResolvedValueOnce(seed)
      .mockResolvedValueOnce(approved)
      .mockResolvedValue(queueSnapshot([]));
    f.deps.approveOutline = vi.fn(async () => {
      expect(transitionPhase(f.cwd, "batching")).toBe(true);
      return ok(f.cwd);
    });
    patchState(f.cwd, { draftPages: [draftPage("seed")] });
    let releaseCancel: (() => void) | undefined;
    const cancelGate = new Promise<void>((resolve) => { releaseCancel = resolve; });
    f.cancelPlanning.mockImplementation(async () => {
      expect((await readCoverageCampaign(f.wikiDir))?.status).toBe("stopped");
      await cancelGate;
      return ok(f.cwd);
    });
    const refill = vi.fn(async ({ campaignId }: { campaignId: string }) => ({
      kind: "limit" as const,
      campaignId,
      reason: "call-limit" as const,
    }));
    f.deps.refillCampaign = refill;

    await launchCoverageCampaign(
      {
        cwd: f.cwd,
        wikiDir: f.wikiDir,
        agentId: "codex",
        queueStock: 1,
        envelope: { agentCalls: 4, estimatedTokens: 4_000, elapsedMs: 120_000 },
      },
      f.deps,
    );
    await markCoverageCampaignApproved(f.wikiDir);
    await runCoverageCampaignTickForTests(f.wikiDir);
    await runCoverageCampaignTickForTests(f.wikiDir);
    await vi.waitFor(() => expect(refill).toHaveBeenCalledTimes(1), { timeout: 1_000 });
    await vi.waitFor(() => expect(f.cancelPlanning).toHaveBeenCalledTimes(1), { timeout: 1_000 });

    let returned = false;
    const stopPromise = stopCoverageCampaignExecution({ cwd: f.cwd, wikiDir: f.wikiDir });
    void stopPromise.then(() => { returned = true; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(returned).toBe(false);
    expect((await readCoverageCampaign(f.wikiDir))?.status).toBe("stopped");

    releaseCancel?.();
    const stopped = await stopPromise;
    expect(stopped?.stopReason).toBe("call-limit");
  });
  it("prepares a stopped campaign without Planning and exposes demoted approvals", async () => {
    const f = await fixture();
    const created = await createCoverageCampaign(f.wikiDir, {
      id: "resume-preview",
      agentId: "codex",
      envelope: { agentCalls: 3, estimatedTokens: 3_000, elapsedMs: 120_000 },
      now: f.clock.value,
    });
    await stopCoverageCampaign(f.wikiDir, "cancelled", f.clock.value + 1);
    const graph = {
      report: {
        totals: { files: 3, documented: 1, mapped: 1, unmapped: 1 },
        areas: [],
        files: [],
        gaps: [{ path: "src/missing.ts", tier: "unmapped", degree: 0, area: null }],
      },
      edges: [],
      map: { pages: [] },
    } as unknown as CoverageGraph;
    const queue = { ...queueSnapshot([]), demotedApprovals: 2 };
    const injected = {
      ...f.deps,
      refreshQueue: vi.fn(async () => queue),
      buildCoverageGraph: vi.fn(async () => graph),
    };

    const first = await prepareCoverageCampaignResume(
      { cwd: f.cwd, wikiDir: f.wikiDir, campaignId: created.id },
      injected,
    );
    const second = await prepareCoverageCampaignResume(
      { cwd: f.cwd, wikiDir: f.wikiDir, campaignId: created.id },
      injected,
    );

    expect(first.preview.resumeToken).toBe(second.preview.resumeToken);
    expect(first.preview.demotedApprovalCount).toBe(2);
    expect(first.preview.coverage.gapCount).toBe(1);
    expect(f.startPlanning).not.toHaveBeenCalled();
    expect(f.refillCampaign).not.toHaveBeenCalled();
    expect((await readCoverageCampaign(f.wikiDir))?.batchesRun).toBe(0);
  });

  it("allows only one concurrent Resume confirmation to claim the stopped record", async () => {
    const f = await fixture();
    const created = await createCoverageCampaign(f.wikiDir, {
      id: "resume-cas",
      agentId: "codex",
      envelope: { agentCalls: 3, estimatedTokens: 3_000, elapsedMs: 120_000 },
      now: f.clock.value,
    });
    await stopCoverageCampaign(f.wikiDir, "cancelled", f.clock.value + 1);
    const graph = {
      report: { totals: { files: 0, documented: 0, mapped: 0, unmapped: 0 }, areas: [], files: [], gaps: [] },
      edges: [],
      map: { pages: [] },
    } as unknown as CoverageGraph;
    const injected = {
      ...f.deps,
      refreshQueue: vi.fn(async () => queueSnapshot([])),
      buildCoverageGraph: vi.fn(async () => graph),
    };
    const prepared = await prepareCoverageCampaignResume(
      { cwd: f.cwd, wikiDir: f.wikiDir, campaignId: created.id },
      injected,
    );
    const input = {
      cwd: f.cwd,
      wikiDir: f.wikiDir,
      campaignId: created.id,
      resumeToken: prepared.preview.resumeToken,
    };
    const results = await Promise.allSettled([
      confirmCoverageCampaignResume(input, injected),
      confirmCoverageCampaignResume(input, injected),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(f.startPlanning).toHaveBeenCalledTimes(1);
    expect(["running", "waiting-review"]).toContain((await readCoverageCampaign(f.wikiDir))?.status);
    expect((await readCoverageCampaign(f.wikiDir))?.batchesRun).toBe(1);
  });
  it("rejects a Resume confirmation when the stopped queue evidence changes", async () => {
    const f = await fixture();
    const created = await createCoverageCampaign(f.wikiDir, {
      id: "resume-stale-token",
      agentId: "codex",
      envelope: { agentCalls: 3, estimatedTokens: 3_000, elapsedMs: 120_000 },
      now: f.clock.value,
    });
    await stopCoverageCampaign(f.wikiDir, "cancelled", f.clock.value + 1);
    const graph = {
      report: { totals: { files: 0, documented: 0, mapped: 0, unmapped: 0 }, areas: [], files: [], gaps: [] },
      edges: [],
      map: { pages: [] },
    } as unknown as CoverageGraph;
    let queue = queueSnapshot([queueItem("reviewed", "approved")]);
    const injected = {
      ...f.deps,
      refreshQueue: vi.fn(async () => queue),
      buildCoverageGraph: vi.fn(async () => graph),
    };
    const prepared = await prepareCoverageCampaignResume(
      { cwd: f.cwd, wikiDir: f.wikiDir, campaignId: created.id },
      injected,
    );
    queue = queueSnapshot([{ ...queueItem("reviewed", "approved"), reviewHash: "b".repeat(64) }]);

    await expect(
      confirmCoverageCampaignResume(
        { cwd: f.cwd, wikiDir: f.wikiDir, campaignId: created.id, resumeToken: prepared.preview.resumeToken },
        injected,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(f.startPlanning).not.toHaveBeenCalled();
    expect((await readCoverageCampaign(f.wikiDir))?.status).toBe("stopped");
  });

  it("resumes the same identity with cumulative counters and is recovered after restart", async () => {
    const f = await fixture();
    const created = await createCoverageCampaign(f.wikiDir, {
      id: "resume-identity",
      agentId: "codex",
      envelope: { agentCalls: 3, estimatedTokens: 3_000, elapsedMs: 120_000 },
      now: f.clock.value,
    });
    const reservation = await reserveCoverageCampaignCall({
      wikiDir: f.wikiDir,
      campaignId: created.id,
      estimatedTokens: 500,
      now: f.clock.value + 10,
    });
    expect(reservation.ok).toBe(true);
    await settleCoverageCampaignCall({
      wikiDir: f.wikiDir,
      campaignId: created.id,
      reservedTokens: 500,
      actualTokens: 500,
      durationMs: 0,
      now: f.clock.value + 20,
    });
    await stopCoverageCampaign(f.wikiDir, "cancelled", f.clock.value + 21);
    const graph = {
      report: { totals: { files: 0, documented: 0, mapped: 0, unmapped: 0 }, areas: [], files: [], gaps: [] },
      edges: [],
      map: { pages: [] },
    } as unknown as CoverageGraph;
    const injected = {
      ...f.deps,
      refreshQueue: vi.fn(async () => queueSnapshot(Array.from({ length: 16 }, (_, index) => queueItem("stock-" + index, "ready")))),
      buildCoverageGraph: vi.fn(async () => graph),
    };
    const prepared = await prepareCoverageCampaignResume(
      { cwd: f.cwd, wikiDir: f.wikiDir, campaignId: created.id },
      injected,
    );
    const resumed = await confirmCoverageCampaignResume(
      { cwd: f.cwd, wikiDir: f.wikiDir, campaignId: created.id, resumeToken: prepared.preview.resumeToken },
      injected,
    );
    expect(resumed.id).toBe(created.id);
    expect(resumed.consumed.agentCalls).toBe(1);
    expect(resumed.consumed.estimatedTokens).toBe(500);
    expect(resumed.batchesRun).toBe(1);
    expect(f.startPlanning).toHaveBeenCalledTimes(1);

    await clearCoverageCampaignSupervisorsForTests();
    const recovered = await inspectCoverageCampaign({ cwd: f.cwd, wikiDir: f.wikiDir });
    expect(recovered?.id).toBe(created.id);
    expect(recovered?.status).toBe("stopped");
    expect(recovered?.stopReason).toBe("application-restarted");
  });
});
