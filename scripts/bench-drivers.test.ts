import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Agent, AgentInvokeOptions, AgentResult, AgentTraceEvent } from "@/lib/agents/agent";
import { TRACES_DIR } from "@/lib/bench/serialize";
import { createTraceRecorder, parseTrace } from "@/lib/bench/trace";

import type { Invocation } from "./bench-drivers";
import {
  recordingAgent,
  WORKFLOW_PROMPT_SOURCES,
  writeTrace,
} from "./bench-drivers";

const toolEvent: AgentTraceEvent = {
  kind: "tool",
  round: 1,
  tool: "read_file",
  observation: { outcome: "ok", read: [{ path: "src/a.ts", lines: [1, 10] }] },
  resultChars: 120,
  latencyMs: 2,
};

/** An API-shaped Agent that emits one tool event, or throws. */
function fakeAgent(behaviour: "ok" | "throw" = "ok"): Agent {
  return {
    id: "fake",
    toolChannel: "api",
    async invoke(_prompt: string, opts?: AgentInvokeOptions): Promise<AgentResult> {
      if (behaviour === "throw") throw new Error("network down");
      opts?.onTraceEvent?.(toolEvent);
      return {
        code: 0,
        stdout: "answer",
        stderr: "",
        usage: { inputTokens: 10, outputTokens: 2 },
        invocation: { transport: "api", terminalReason: "completed", apiRounds: 1, retries: 0 },
      };
    },
  } as Agent;
}

describe("WORKFLOW_PROMPT_SOURCES", () => {
  it("names prompt modules that exist, so the treatment digest reads real wording", async () => {
    const root = join(import.meta.dirname, "..");
    for (const path of Object.values(WORKFLOW_PROMPT_SOURCES).flat()) {
      await expect(readFile(join(root, path), "utf8")).resolves.toMatch(/prompt|instruction/i);
    }
  });
});

describe("recordingAgent with a trace", () => {
  it("frames each invocation and tags the adapter's events with it", async () => {
    const trace = createTraceRecorder();
    const sink: Invocation[] = [];
    const agent = recordingAgent(fakeAgent(), (inv) => sink.push(inv), trace);

    await agent.invoke("first prompt", { cwd: process.cwd(), attribution: { stage: "generation" } });
    await agent.invoke("second", { cwd: process.cwd() });

    const events = trace.events();
    expect(events.map((e) => e.kind)).toEqual([
      "invocation-start",
      "tool",
      "invocation-end",
      "invocation-start",
      "tool",
      "invocation-end",
    ]);
    expect(events[0]).toMatchObject({ invocation: 1, promptChars: 12, stage: "generation" });
    expect(events[4]).toMatchObject({ kind: "tool", invocation: 2 });
    expect(events[2]).toMatchObject({
      transport: "api",
      terminalReason: "completed",
      apiRounds: 1,
      usage: { inputTokens: 10, outputTokens: 2 },
    });
    expect(sink).toHaveLength(2);
  });

  it("never puts the prompt text in the trace", async () => {
    const trace = createTraceRecorder();
    await recordingAgent(fakeAgent(), () => {}, trace).invoke("TOP SECRET PROMPT", { cwd: process.cwd() });
    expect(JSON.stringify(trace.events())).not.toContain("TOP SECRET");
  });

  it("still forwards events to the caller's own receiver", async () => {
    const seen: AgentTraceEvent[] = [];
    await recordingAgent(fakeAgent(), () => {}, createTraceRecorder()).invoke("p", {
      cwd: process.cwd(),
      onTraceEvent: (e) => seen.push(e),
    });
    expect(seen).toEqual([toolEvent]);
  });

  it("closes an invocation that threw, then rethrows", async () => {
    const trace = createTraceRecorder();
    const agent = recordingAgent(fakeAgent("throw"), () => {}, trace);

    await expect(agent.invoke("p", { cwd: process.cwd() })).rejects.toThrow("network down");
    expect(trace.events().at(-1)).toMatchObject({
      kind: "invocation-end",
      transport: "unknown",
      terminalReason: "error",
    });
  });

  it("passes options through untouched without a trace", async () => {
    let received: AgentInvokeOptions | undefined;
    const inner = {
      ...fakeAgent(),
      async invoke(_p: string, opts?: AgentInvokeOptions) {
        received = opts;
        return { code: 0, stdout: "", stderr: "" };
      },
    } as Agent;
    const opts = { cwd: "/x" };
    await recordingAgent(inner, () => {}).invoke("p", opts);
    expect(received).toBe(opts);
  });
});

describe("writeTrace", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "bench-trace-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("writes a trace that parses back", async () => {
    const trace = createTraceRecorder();
    await recordingAgent(fakeAgent(), () => {}, trace).invoke("p", { cwd: process.cwd() });
    await writeTrace(root, "run-1", "case-1", trace.events());

    const text = await readFile(join(root, TRACES_DIR, "run-1", "case-1.jsonl"), "utf8");
    expect(parseTrace(text).events).toEqual(trace.events());
  });

  it("never throws when the trace cannot be written", async () => {
    // A file where the traces directory should be makes mkdir fail.
    await writeFile(join(root, "bench"), "not a directory");
    await expect(writeTrace(root, "run-1", "case-1", [])).resolves.toBeUndefined();
  });
});
