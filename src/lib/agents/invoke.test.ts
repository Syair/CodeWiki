import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENTS } from "./catalog";
import {
  invokeAgent,
  killTrackedAgentChildren,
  trackAgentChild,
} from "./invoke";
import type { InvokeOptions } from "./invoke";
import type { AgentStatus } from "./detect";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn() };
});

const spawnMock = vi.mocked(spawn);

/**
 * A spawned agent CLI outlives the request that started it, and on Windows it
 * is not in the server's process group — so nothing kills it when the server
 * goes down. These cover the tracking contract the exit hook depends on; the
 * hook body itself is `killTrackedAgentChildren`, exercised directly rather
 * than by emitting signals inside the test runner.
 */
class FakeChild extends EventEmitter {
  signals: Array<NodeJS.Signals | number | undefined> = [];
  kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(signal);
    return true;
  }
}

const fake = () => new FakeChild() as unknown as ChildProcess & FakeChild;

class FakeStdin extends EventEmitter {
  writes: string[] = [];
  ended = false;

  write(chunk: string): boolean {
    this.writes.push(chunk);
    return true;
  }

  end(): this {
    this.ended = true;
    return this;
  }
}

class FakeInvokedChild extends FakeChild {
  stdin = new FakeStdin();
}

function statusFromCatalog(id: "claude" | "codex"): AgentStatus {
  const entry = AGENTS.find((agent) => agent.id === id);
  if (!entry || entry.transport !== "cli") {
    throw new Error(`Expected ${id} to be a CLI catalog entry`);
  }

  return {
    id: entry.id,
    name: entry.name,
    transport: "cli",
    binary: entry.binary ?? null,
    available: true,
    path: `/test-bin/${entry.binary}`,
    version: "test",
    invokeArgs: entry.invokeArgs ?? [],
    ...(entry.model ? { model: entry.model } : {}),
    ...(entry.effort ? { effort: entry.effort } : {}),
    ...(entry.mcp ? { mcp: entry.mcp } : {}),
  };
}

afterEach(() => {
  killTrackedAgentChildren();
});

beforeEach(() => {
  spawnMock.mockReset();
});

describe("invokeAgent argv", () => {
  const cases: Array<{
    agentId: "claude" | "codex";
    options: InvokeOptions;
    expectedArgs: string[];
  }> = [
    { agentId: "claude", options: { cwd: process.cwd() }, expectedArgs: ["-p"] },
    {
      agentId: "claude",
      options: { cwd: process.cwd(), model: "sonnet" },
      expectedArgs: ["--model", "sonnet", "-p"],
    },
    {
      agentId: "claude",
      options: { cwd: process.cwd(), model: "sonnet", effort: "medium" },
      expectedArgs: ["--effort", "medium", "--model", "sonnet", "-p"],
    },
    { agentId: "codex", options: { cwd: process.cwd() }, expectedArgs: ["exec", "-"] },
    {
      agentId: "codex",
      options: { cwd: process.cwd(), model: "gpt-5.6" },
      expectedArgs: ["exec", "--model", "gpt-5.6", "-"],
    },
    {
      agentId: "codex",
      options: { cwd: process.cwd(), model: "gpt-5.6-terra", effort: "low" },
      expectedArgs: [
        "exec",
        "--config",
        'model_reasoning_effort="low"',
        "--model",
        "gpt-5.6-terra",
        "-",
      ],
    },
  ];

  it.each(cases)("spawns $agentId with its catalog argv", ({ agentId, options, expectedArgs }) => {
    const child = new FakeInvokedChild();
    spawnMock.mockReturnValue(child as unknown as ChildProcess);

    const result = invokeAgent(statusFromCatalog(agentId), "prompt over stdin", options);

    expect(result).toBe(child);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock.mock.calls[0]?.[1]).toEqual(expectedArgs);
    expect(child.stdin.writes).toEqual(["prompt over stdin"]);
    expect(child.stdin.ended).toBe(true);
  });

  it("rejects a model outside the runtime catalog before spawning", () => {
    expect(() =>
      invokeAgent(statusFromCatalog("claude"), "prompt", { cwd: process.cwd(), model: "gpt-4o" }),
    ).toThrow('Unknown model "gpt-4o" for agent "claude"');

    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe("agent child tracking", () => {
  it("SIGTERMs every live child at teardown", () => {
    const first = fake();
    const second = fake();
    trackAgentChild(first);
    trackAgentChild(second);

    killTrackedAgentChildren();

    expect(first.signals).toEqual(["SIGTERM"]);
    expect(second.signals).toEqual(["SIGTERM"]);
    // Forgotten as it is killed, so a second teardown pass is a no-op.
    killTrackedAgentChildren();
    expect(first.signals).toEqual(["SIGTERM"]);
    expect(second.signals).toEqual(["SIGTERM"]);
  });

  it("forgets a child that exited on its own", () => {
    const child = fake();
    trackAgentChild(child);
    child.emit("close", 0);

    killTrackedAgentChildren();
    expect(child.signals).toEqual([]);
  });

  it("forgets a child that failed to spawn", () => {
    const child = fake();
    trackAgentChild(child);
    child.emit("error", new Error("ENOENT"));

    killTrackedAgentChildren();
    expect(child.signals).toEqual([]);
  });

  it("registers the process hook once, however many children are tracked", () => {
    // A dev hot reload re-evaluates this module while the previous instance's
    // children are still running; double registration would leak a listener
    // per reload and trip Node's max-listeners warning.
    trackAgentChild(fake());
    const exitListeners = process.listenerCount("exit");
    const termListeners = process.listenerCount("SIGTERM");

    for (let index = 0; index < 5; index += 1) trackAgentChild(fake());

    expect(process.listenerCount("exit")).toBe(exitListeners);
    expect(process.listenerCount("SIGTERM")).toBe(termListeners);
  });

  it("survives a child whose kill throws", () => {
    const child = fake();
    child.kill = () => {
      throw new Error("ESRCH");
    };
    trackAgentChild(child);
    const survivor = fake();
    trackAgentChild(survivor);

    expect(() => killTrackedAgentChildren()).not.toThrow();
    expect(survivor.signals).toEqual(["SIGTERM"]);
  });
});
