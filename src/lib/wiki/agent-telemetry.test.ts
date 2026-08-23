import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentCall } from "@/lib/agents";
import { createProjectAgentTelemetry } from "./agent-telemetry";
import { currentRunId, getState, newAbortController, resetState } from "./outline-state";

let cwd: string;

const AGENT = { id: "claude", model: "sonnet" };

const call = (overrides: Partial<AgentCall> = {}): AgentCall => ({
  prompt: "prompt",
  output: "output",
  code: 0,
  durationMs: 100,
  ...overrides,
});

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "agent-telemetry-"));
  resetState(cwd);
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

describe("the project telemetry sink", () => {
  it("splits cost by the stage the invocation labelled itself with", () => {
    const telemetry = createProjectAgentTelemetry({ projectPath: cwd });

    telemetry.onCall(call({ attribution: { stage: "scout" } }), AGENT);
    telemetry.onCall(call({ attribution: { stage: "generation" } }), AGENT);
    telemetry.onCall(call({ attribution: { stage: "generation" } }), AGENT);

    const { tokenUsage, throughput } = getState(cwd);
    expect(tokenUsage.planning.calls).toBe(1);
    expect(tokenUsage.generation.calls).toBe(2);
    expect(throughput.invocations.map((record) => record.stage)).toEqual([
      "scout",
      "generation",
      "generation",
    ]);
  });

  it("bills an unlabelled invocation as planning overhead", () => {
    const telemetry = createProjectAgentTelemetry({ projectPath: cwd });

    telemetry.onCall(call(), AGENT);

    expect(getState(cwd).tokenUsage.planning.calls).toBe(1);
    expect(getState(cwd).throughput.invocations[0].stage).toBe("other");
  });

  it("marks a speculative-lane invocation without a second sink", () => {
    const telemetry = createProjectAgentTelemetry({ projectPath: cwd });

    telemetry.onCall(
      call({ attribution: { stage: "scout", unit: "area:a", speculative: true } }),
      AGENT,
    );
    telemetry.onCall(call({ attribution: { stage: "scout", unit: "area:b" } }), AGENT);

    const [hidden, foreground] = getState(cwd).throughput.invocations;
    expect(hidden.speculative).toBe(true);
    expect(foreground.speculative).toBeUndefined();
  });

  it("stops billing once its run has been superseded", () => {
    // A cancelled run's SIGTERMed children resolve after the user has already
    // started a fresh plan; their cost must not land on the new run.
    const telemetry = createProjectAgentTelemetry({ projectPath: cwd });
    telemetry.ownedBy(currentRunId(cwd));

    telemetry.onCall(call({ attribution: { stage: "scout" } }), AGENT);
    newAbortController(cwd); // a new run stamps a new identity
    telemetry.onCall(call({ attribution: { stage: "scout" } }), AGENT);

    expect(getState(cwd).tokenUsage.planning.calls).toBe(1);
  });

  it("bills unconditionally when no run has claimed it", () => {
    // A route-driven one-shot has no run to be superseded by.
    const telemetry = createProjectAgentTelemetry({ projectPath: cwd });

    telemetry.onCall(call({ attribution: { stage: "generation" } }), AGENT);
    newAbortController(cwd);
    telemetry.onCall(call({ attribution: { stage: "generation" } }), AGENT);

    expect(getState(cwd).tokenUsage.generation.calls).toBe(2);
  });
});
