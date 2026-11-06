/**
 * The bounds every resolved Agent carries (COD-172). The point of composing
 * them at resolution is that there is no way to obtain an Agent without them —
 * these tests exercise the public API, not the wrappers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAgent } from "./resolve";
import { configuredAgentCapacity } from "./capacity";
import type { AgentStatus } from "./detect";
import type { Agent } from "./agent";

const status = (id: string): AgentStatus => ({
  id,
  name: id,
  transport: "cli",
  binary: id,
  available: true,
  path: `/usr/bin/${id}`,
  version: null,
  invokeArgs: ["-p"],
});

const AGENTS = [status("claude"), status("codex")];

/** Replace the constructed CLI agent with one whose invoke we control. */
const cli = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("./cli-agent", () => ({ createCliAgent: cli.create }));

let inFlight = 0;
let peak = 0;
let release: (() => void)[] = [];

function blockingAgent(): Agent {
  return {
    id: "claude",
    version: null,
    model: null,
    effort: null,
    toolChannel: null,
    invoke: () =>
      new Promise((resolve) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        release.push(() => {
          inFlight -= 1;
          resolve({ stdout: "out", stderr: "", code: 0 });
        });
      }),
  };
}

beforeEach(() => {
  inFlight = 0;
  peak = 0;
  release = [];
  cli.create.mockImplementation(() => blockingAgent());
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Yield until capacity has been acquired, then let every waiter finish. */
async function drain(): Promise<void> {
  for (let spins = 0; spins < 100 && release.length === 0; spins += 1) {
    await Promise.resolve();
  }
  while (release.length > 0) {
    release.shift()!();
    for (let spins = 0; spins < 10; spins += 1) await Promise.resolve();
  }
}

describe("resolution bounds", () => {
  it("hands back a metered Agent even when nobody supplied a sink", async () => {
    const resolved = await resolveAgent({
      agentId: "claude",
      detected: AGENTS,
      policy: { capacityKey: "no-sink" },
    });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    // The returned Agent is not the constructed one — it is wrapped.
    expect(resolved.agent).not.toBe(cli.create.mock.results[0]?.value);
    const invocation = resolved.agent.invoke("prompt", { cwd: process.cwd() });
    await drain();
    await expect(invocation).resolves.toMatchObject({ code: 0 });
  });

  it("reports every invocation to the policy's sink with the Agent identity", async () => {
    const calls: { prompt: string; agentId: string }[] = [];
    const resolved = await resolveAgent({
      agentId: "claude",
      detected: AGENTS,
      policy: {
        capacityKey: "sink",
        onCall: (call, agent) => calls.push({ prompt: call.prompt, agentId: agent.id }),
      },
    });
    if (!resolved.ok) throw new Error(resolved.message);

    const invocation = resolved.agent.invoke("hello", { cwd: process.cwd() });
    await drain();
    await invocation;

    expect(calls).toEqual([{ prompt: "hello", agentId: "claude" }]);
  });

  it("queues separately resolved Agents behind one shared pool", async () => {
    // Two pipelines, two resolutions, one project: the cap has to bound them
    // together, which is exactly what a per-pipeline wrapper could not do.
    const policy = { capacityKey: "shared-project", capacityLimit: 2 };
    const planning = await resolveAgent({ agentId: "claude", detected: AGENTS, policy });
    const generation = await resolveAgent({ agentId: "codex", detected: AGENTS, policy });
    if (!planning.ok || !generation.ok) throw new Error("resolution failed");

    const invocations = [
      planning.agent.invoke("a", { cwd: process.cwd() }),
      planning.agent.invoke("b", { cwd: process.cwd() }),
      generation.agent.invoke("c", { cwd: process.cwd() }),
      generation.agent.invoke("d", { cwd: process.cwd() }),
    ];
    await drain();
    await Promise.all(invocations);

    expect(peak).toBe(2);
  });

  it("falls back to the configured global cap when the policy names none", async () => {
    const cap = configuredAgentCapacity();
    const policy = { capacityKey: "default-cap" };
    const resolved = await resolveAgent({ agentId: "claude", detected: AGENTS, policy });
    if (!resolved.ok) throw new Error(resolved.message);

    const invocations = Array.from({ length: cap + 2 }, (_, i) =>
      resolved.agent.invoke(`p${i}`, { cwd: process.cwd() }),
    );
    await drain();
    await Promise.all(invocations);

    expect(peak).toBe(cap);
  });
});
