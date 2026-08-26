import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setInterval as setNodeInterval } from "node:timers";
import type { Agent } from "@/lib/agents";
import type { OutlineState } from "./outline-state";
import type { RunSnapshot } from "./run-store";

type LegacyRunRegistry = Map<
  string,
  {
    runs: Map<
      string,
      {
        snapshot: RunSnapshot<{ completed: number }>;
        controller: AbortController;
        heartbeat?: ReturnType<typeof setInterval>;
        terminalAt?: number;
        lastAccessOrder?: number;
      }
    >;
    nextId?: number;
    nextAccessOrder?: number;
  }
>;

type LegacyOutlineStore = {
  state: Map<string, OutlineState>;
  aborts: Map<string, AbortController>;
  heartbeats: Map<
    string,
    { timer: ReturnType<typeof setInterval>; runId: number }
  >;
  nextRunId?: number;
  terminalMeta?: Map<
    string,
    { terminalAt: number; lastAccessOrder: number }
  >;
  nextAccessOrder?: number;
};

type RegistryGlobals = {
  __codewikiRunOwnership?: Map<string, unknown>;
  __codewikiRunStores?: LegacyRunRegistry;
  __codewikiOutlineStore?: LegacyOutlineStore;
};

const globals = globalThis as unknown as RegistryGlobals;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  delete globals.__codewikiRunOwnership;
  delete globals.__codewikiRunStores;
  delete globals.__codewikiOutlineStore;
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  delete globals.__codewikiRunOwnership;
  delete globals.__codewikiRunStores;
  delete globals.__codewikiOutlineStore;
});

describe("pre-COD-201 registry migration", () => {
  it("keeps a legacy operation run visible and cancellable", async () => {
    const kind = "legacy-operation";
    const projectPath = "/legacy-operation";
    const controller = new AbortController();
    const heartbeat = setInterval(() => {}, 1_000);
    const snapshot: RunSnapshot<{ completed: number }> = {
      id: "legacy-operation-1",
      projectPath,
      phase: "running",
      agent: { id: "fake", model: null, effort: null },
      startedAt: "2026-08-25T00:00:00.000Z",
      updatedAt: "2026-08-25T00:00:01.000Z",
      lastActivityAt: "2026-08-25T00:00:01.000Z",
      heartbeatAt: "2026-08-25T00:00:01.000Z",
      completed: 1,
    };
    globals.__codewikiRunStores = new Map([
      [
        kind,
        {
          runs: new Map([
            [
              projectPath,
              {
                snapshot,
                controller,
                heartbeat,
                lastAccessOrder: 4,
              },
            ],
          ]),
          nextId: 7,
          nextAccessOrder: 4,
        },
      ],
    ]);

    const [{ createFakeAgent }, { createRunStore }] = await Promise.all([
      import("@/lib/agents"),
      import("./run-store"),
    ]);
    const agent: Agent = createFakeAgent({ respond: "" });
    const store = createRunStore<
      { completed: number },
      { cwd: string; agent: Agent }
    >({
      kind,
      initialDetail: () => ({ completed: 0 }),
      execute: async () => {},
    });

    expect(store.get(projectPath)).toMatchObject({
      id: snapshot.id,
      phase: "running",
      completed: 1,
    });
    snapshot.completed = 2;
    expect(store.get(projectPath)?.completed).toBe(2);
    expect(store.start({ cwd: projectPath, agent })).toMatchObject({
      ok: false,
      snapshot: { id: snapshot.id },
    });

    expect(store.cancel(projectPath)?.phase).toBe("cancelling");
    expect(controller.signal.aborted).toBe(true);
    store.clear(projectPath);
  });

  it("keeps the legacy Planning state, controller, and heartbeat ownership", async () => {
    const projectPath = "/legacy-outline";
    const controller = new AbortController();
    const tick = vi.fn();
    // jsdom's fake-timer overload is numeric while the server store owns a
    // Node timeout; at runtime both are accepted by clearInterval.
    const timer = setNodeInterval(tick, 1_000) as unknown as ReturnType<
      typeof setInterval
    >;
    const state = {
      projectPath,
      runId: 41,
      phase: "surveying",
      updatedAt: "2026-08-25T00:00:01.000Z",
    } as OutlineState;
    globals.__codewikiOutlineStore = {
      state: new Map([[projectPath, state]]),
      aborts: new Map([[projectPath, controller]]),
      heartbeats: new Map([[projectPath, { timer, runId: state.runId }]]),
      nextRunId: state.runId,
      terminalMeta: new Map(),
      nextAccessOrder: 3,
    };

    const outline = await import("./outline-state");
    expect(outline.getState(projectPath)).toBe(state);
    expect(outline.currentRunId(projectPath)).toBe(41);
    expect(outline.getAbortController(projectPath)).toBe(controller);

    outline.clearOutlineStates(projectPath);
    expect(controller.signal.aborted).toBe(true);
    vi.advanceTimersByTime(3_000);
    expect(tick).not.toHaveBeenCalled();
  });
});
