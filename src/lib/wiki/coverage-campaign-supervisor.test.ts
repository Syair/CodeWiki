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
} from "./outline-state";
import { ok } from "./planning-result";
import {
  clearCoverageCampaignSupervisorsForTests,
  COVERAGE_CAMPAIGN_MAX_TIMER_MS,
  inspectCoverageCampaign,
  launchCoverageCampaign,
  markCoverageCampaignApproved,
  runCoverageCampaignTickForTests,
  stopCoverageCampaignExecution,
  type CoverageCampaignSupervisorDeps,
} from "./coverage-campaign-supervisor";
import { createCoverageCampaign, readCoverageCampaign, stopCoverageCampaign } from "./coverage-campaign-store";

type Fixture = {
  cwd: string;
  wikiDir: string;
  deps: Partial<CoverageCampaignSupervisorDeps>;
  startPlanning: ReturnType<typeof vi.fn>;
  cancelPlanning: ReturnType<typeof vi.fn>;
  updateBacklogStatus: ReturnType<typeof vi.fn>;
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
  const deps: Partial<CoverageCampaignSupervisorDeps> = {
    startPlanning,
    cancelPlanning,
    updateBacklogStatus,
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

beforeEach(() => {
  clearCoverageCampaignSupervisorsForTests();
});

afterEach(async () => {
  clearCoverageCampaignSupervisorsForTests();
  clearOutlineStates();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("Coverage campaign supervisor", () => {
  it("keeps review human-gated, then chains a later terminal batch", async () => {
    const f = await fixture();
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
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await readCoverageCampaign(f.wikiDir))?.stopReason).toBe("time-limit");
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
});
