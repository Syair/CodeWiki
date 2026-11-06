import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Agent, AgentInvokeOptions, AgentResult, AgentTraceEvent } from "@/lib/agents/agent";
import type { ResolveAgentInput } from "@/lib/agents/resolve";
import { TRACES_DIR } from "@/lib/bench/serialize";
import { createTraceRecorder, parseTrace } from "@/lib/bench/trace";
import { observeCalls } from "@/lib/bench/trial";
import { ROUTED_RUNTIME_POLICY, runAskTurn } from "@/lib/wiki/ask/ask";
import { FROZEN_ASK_CONFIGURATION, ROUTED_ASK_CONFIGURATION, type AskRoutingRecord } from "@/lib/wiki/ask/ask-routing";
import { _clearPageBodyCorpusCache } from "@/lib/wiki/search/body-search";

import type { Invocation } from "./bench-drivers";
import {
  invocationCounter,
  recordingAgent,
  routedAgentBuilder,
  routingRefusal,
  toCall,
  WORKFLOW_PROMPT_SOURCES,
  writeTrace,
} from "./bench-drivers";
import { createFakeAgent } from "@/test/agents";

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

describe("routingRefusal", () => {
  it("accepts only the frozen configuration, with its effort high or unset", () => {
    const { agentId, model } = FROZEN_ASK_CONFIGURATION;
    expect(routingRefusal({ agentId, model: model!, effort: "high" })).toBeNull();
    expect(routingRefusal({ agentId, model: model!, effort: undefined })).toBeNull();
    expect(routingRefusal({ agentId, model: model!, effort: "max" })).toMatch(/every turn would fall back/);
    expect(routingRefusal({ agentId: "claude", model: undefined, effort: undefined })).toMatch(/frozen configuration/);
  });
});

describe("routedAgentBuilder", () => {
  const PAGE = `---
id: pg_aaaa1111
title: Drift detection
type: flow
generated_at_sha: 0000000000000000000000000000000000000000
references: []
---

A stale page is refreshed in place; a broken one asks for investigation.
`;
  const grounded = JSON.stringify({
    answer: "In place.",
    pages: [{ slug: "drift-detection" }],
    quotes: [{ slug: "drift-detection", quote: "A stale page is refreshed in place" }],
  });
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "bench-routing-"));
    await mkdir(join(cwd, ".codewiki"), { recursive: true });
    await writeFile(join(cwd, ".codewiki", "drift-detection.mdx"), PAGE, "utf8");
    _clearPageBodyCorpusCache();
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  });

  it("resolves with the run's options, changing only model, effort and the runtime overrides", async () => {
    const asked: ResolveAgentInput[] = [];
    const build = routedAgentBuilder({
      capacityKey: "/repo",
      repositoryTools: "symbols",
      record: () => {},
      trace: createTraceRecorder(),
      nextInvocation: invocationCounter(),
      resolve: async (input) => {
        asked.push(input);
        return { ok: true, agent: fakeAgent() };
      },
    });
    expect(await build({ ...ROUTED_ASK_CONFIGURATION }, ROUTED_RUNTIME_POLICY)).not.toBeNull();
    expect(asked).toEqual([
      {
        agentId: "deepseek",
        model: "deepseek-v4-flash",
        effort: "none",
        policy: { capacityKey: "/repo" },
        repositoryTools: "symbols",
        runtimePolicy: { roundAttempts: 1 },
      },
    ]);
    const unbuilt = routedAgentBuilder({
      capacityKey: "/repo",
      repositoryTools: "baseline",
      record: () => {},
      trace: createTraceRecorder(),
      nextInvocation: invocationCounter(),
      resolve: async () => ({ ok: false, reason: "unavailable", message: "no key" }),
    });
    expect(await unbuilt({ ...ROUTED_ASK_CONFIGURATION }, ROUTED_RUNTIME_POLICY)).toBeNull();
  });

  it("counts a routed attempt and its fallback as one invocation sequence, and sums their usage", async () => {
    const trace = createTraceRecorder();
    const sink: Invocation[] = [];
    const record = (invocation: Invocation) => sink.push(invocation);
    const nextInvocation = invocationCounter();
    const usage = { inputTokens: 10, outputTokens: 2 };
    // The routed attempt answers badly, so the fallback runs too.
    const routed = createFakeAgent({ respond: { stdout: "not json", usage }, toolChannel: "api" });
    const fallback = {
      ...createFakeAgent({ respond: { stdout: grounded, usage: { inputTokens: 30, outputTokens: 5 } }, toolChannel: "api" }),
      ...FROZEN_ASK_CONFIGURATION,
      id: "deepseek",
    };
    const records: AskRoutingRecord[] = [];
    const result = await runAskTurn({
      agent: recordingAgent(fallback, record, trace, nextInvocation),
      cwd,
      wikiDir: join(cwd, ".codewiki"),
      question: "Where is a stale page repaired?",
      routing: {
        enabled: true,
        policy: { routedKinds: ["locate"], maxQuestionChars: 400, maxTranscriptTurns: 0, minTopScore: 0, minMargin: 0, minConfidence: 0 },
        createAgent: routedAgentBuilder({
          capacityKey: cwd,
          repositoryTools: "baseline",
          record,
          trace,
          nextInvocation,
          resolve: async () => ({ ok: true, agent: routed }),
        }),
        onRecord: (r) => records.push(r),
      },
    });

    expect(result.status).toBe("answered");
    expect(records[0].fallback).toBe("malformed");
    expect(sink.map((invocation) => invocation.result.stdout)).toEqual(["not json", grounded]);
    const starts = trace.events().filter((event) => event.kind === "invocation-start");
    expect(starts.map((event) => (event as { invocation: number }).invocation)).toEqual([1, 2]);
    expect(observeCalls(sink.map(toCall)).usage).toEqual({
      source: "provider",
      value: { inputTokens: 40, outputTokens: 7 },
    });
  });
});
