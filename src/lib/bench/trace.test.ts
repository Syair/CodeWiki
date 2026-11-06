import { describe, expect, it } from "vitest";

import type { AgentToolObservation } from "@/lib/agents/agent";
import { impactTraceSummary, planImpact } from "@/lib/wiki/freshness/impact";
import { decideAskRoute, FROZEN_ASK_CONFIGURATION } from "@/lib/wiki/ask/ask-routing";
import { evidencePackSummary, selectEvidencePack } from "@/lib/evidence/pack";

import {
  TRACE_SCHEMA_VERSION,
  caseStats,
  compareRuns,
  createTraceRecorder,
  digestText,
  goldFilesOf,
  parseTrace,
  readPathObserved,
  readSequence,
  renderComparison,
  renderRunTrace,
  summarizeTrial,
  traceToJsonl,
  traceToolRetrieval,
} from "./trace";
import type { TraceEvent } from "./trace";
import type { FlowCase, QaCase } from "./types";

function start(caseId = "flow-a", trialIndex = 0): TraceEvent {
  return {
    kind: "trial-start",
    schemaVersion: TRACE_SCHEMA_VERSION,
    runId: "bench-20261006-1200-ab12",
    caseId,
    workflow: "flow",
    trialIndex,
    agent: { id: "deepseek", model: "deepseek-v4-flash", effort: "high", transport: "api", version: null },
    promptTemplateDigest: "tpl-1",
    codewikiSha: "abc1234",
  };
}

function read(path: string, invocation = 1): TraceEvent {
  const observation: AgentToolObservation = { outcome: "ok", read: [{ path, lines: [1, 40] }] };
  return { kind: "tool", invocation, round: 1, tool: "read_file", observation, resultChars: 900, latencyMs: 3 };
}

function invocation(index: number, transport: "api" | "cli" | "unknown" = "api"): TraceEvent[] {
  return [
    { kind: "invocation-start", invocation: index, promptDigest: digestText(`p${index}`), promptChars: 2 },
    {
      kind: "invocation-end",
      invocation: index,
      transport,
      terminalReason: "completed",
      durationMs: 1000,
      apiRounds: 2,
      retries: 0,
      usage: { inputTokens: 100, outputTokens: 20 },
    },
  ];
}

function end(over: Partial<Extract<TraceEvent, { kind: "trial-end" }>> = {}): TraceEvent {
  return {
    kind: "trial-end",
    success: true,
    failure: null,
    durationMs: 4200,
    scores: { recall: 1, precision: 1, f1: 1 },
    toolRetrieval: { source: "provider", value: { recallAt3: 1, recallAt5: 1, reciprocalRank: 1 } },
    ...over,
  };
}

/** A complete one-invocation API trial that read `paths` in order. */
function apiTrial(paths: string[], caseId = "flow-a", trialIndex = 0): TraceEvent[] {
  const [open, close] = invocation(1);
  return [start(caseId, trialIndex), open, ...paths.map((p) => read(p)), close, end()];
}

const flowCase: FlowCase = {
  id: "flow-a",
  sets: ["smoke"],
  workflow: "flow",
  topic: "t",
  gold: {
    references: {
      required: [
        { path: "src/a.ts", symbol: "a" },
        { path: "src/a.ts", symbol: "b" },
        { path: "src/b.ts", symbol: "c" },
      ],
      acceptable: [{ path: "src/c.ts", symbol: "d" }],
    },
  },
};

describe("createTraceRecorder", () => {
  it("keeps every event under the cap", () => {
    const recorder = createTraceRecorder();
    const events = apiTrial(["src/a.ts"]);
    events.forEach((e) => recorder.record(e));
    expect(recorder.events()).toEqual(events);
  });

  it("counts steps past the cap but always keeps the frame", () => {
    const recorder = createTraceRecorder(2);
    recorder.record(start());
    for (const path of ["a", "b", "c", "d"]) recorder.record(read(path));
    recorder.record(end());

    const events = recorder.events();
    expect(events.map((e) => e.kind)).toEqual(["trial-start", "tool", "tool", "trial-end", "truncated"]);
    expect(events.at(-1)).toEqual({ kind: "truncated", dropped: 2 });
  });

  it("defaults to a cap far above a real run", () => {
    const recorder = createTraceRecorder();
    const events = apiTrial(Array.from({ length: 1000 }, (_, i) => `src/f${i}.ts`));
    events.forEach((e) => recorder.record(e));
    expect(recorder.events()).toEqual(events);
  });
});

describe("readSequence", () => {
  it("orders files by first touch, ignoring rereads", () => {
    expect(readSequence(apiTrial(["src/b.ts", "src/a.ts", "src/b.ts"]))).toEqual(["src/b.ts", "src/a.ts"]);
  });

  it("ignores tool calls that read nothing", () => {
    const search: TraceEvent = {
      kind: "tool",
      invocation: 1,
      round: 1,
      tool: "search_text",
      observation: { outcome: "ok", items: 3 },
      resultChars: 50,
      latencyMs: 1,
    };
    expect(readSequence([start(), search])).toEqual([]);
  });
});

describe("readPathObserved", () => {
  it("holds for a complete API trial", () => {
    expect(readPathObserved(apiTrial(["src/a.ts"]))).toBe(true);
  });

  it("fails when any invocation ran through a CLI", () => {
    expect(readPathObserved([start(), ...invocation(1), ...invocation(2, "cli")])).toBe(false);
  });

  it("fails for an invocation that never reported how it ended", () => {
    const [open] = invocation(1);
    expect(readPathObserved([start(), open])).toBe(false);
  });

  it("fails for a trial that made no invocation at all", () => {
    expect(readPathObserved([start(), end()])).toBe(false);
  });

  it("fails for a capped trace, whose later reads were dropped", () => {
    expect(readPathObserved([...apiTrial(["src/a.ts"]), { kind: "truncated", dropped: 1 }])).toBe(false);
  });
});

describe("goldFilesOf", () => {
  it("is the unique required paths of a flow case", () => {
    expect(goldFilesOf(flowCase)).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("is null for qa, whose gold is Pages", () => {
    const qa: QaCase = {
      id: "qa-a",
      sets: ["smoke"],
      workflow: "qa",
      question: "q",
      gold: { pages: { required: ["p"], acceptable: [] } },
    };
    expect(goldFilesOf(qa)).toBeNull();
  });
});

describe("traceToolRetrieval", () => {
  it("scores the observed read path against gold files", () => {
    const events = apiTrial(["src/x.ts", "src/b.ts", "src/a.ts"]);
    expect(traceToolRetrieval(events, ["src/a.ts", "src/b.ts"])).toEqual({
      source: "provider",
      value: { recallAt3: 1, recallAt5: 1, reciprocalRank: 0.5 },
    });
  });

  it("is a measured zero when the observed path missed gold", () => {
    expect(traceToolRetrieval(apiTrial(["src/x.ts"]), ["src/a.ts"])).toEqual({
      source: "provider",
      value: { recallAt3: 0, recallAt5: 0, reciprocalRank: 0 },
    });
  });

  it("is unavailable, not zero, when the read path was not observed", () => {
    expect(traceToolRetrieval([start(), ...invocation(1, "cli")], ["src/a.ts"])).toEqual({
      source: "unavailable",
    });
  });

  it("is unavailable without gold files", () => {
    expect(traceToolRetrieval(apiTrial(["src/a.ts"]), null)).toEqual({ source: "unavailable" });
    expect(traceToolRetrieval(apiTrial(["src/a.ts"]), [])).toEqual({ source: "unavailable" });
  });
});

describe("trace privacy", () => {
  it("holds a prompt only as a digest and a length", () => {
    const prompt = "SECRET PROMPT TEXT with source code";
    const event: TraceEvent = {
      kind: "invocation-start",
      invocation: 1,
      promptDigest: digestText(prompt),
      promptChars: prompt.length,
    };
    const line = traceToJsonl([event]);
    expect(line).not.toContain("SECRET");
    expect(event.promptDigest).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("parseTrace", () => {
  it("round-trips what traceToJsonl wrote", () => {
    const events = apiTrial(["src/a.ts"]);
    expect(parseTrace(traceToJsonl(events))).toEqual({ events, problems: [] });
  });

  it("reads CRLF line endings", () => {
    const events = apiTrial(["src/a.ts"]);
    expect(parseTrace(traceToJsonl(events).replace(/\n/g, "\r\n")).events).toEqual(events);
  });

  it("keeps the readable prefix of a partial trace", () => {
    const text = traceToJsonl([start(), ...invocation(1)]) + '{"kind":"tool","invoc';
    const parsed = parseTrace(text);
    expect(parsed.events).toHaveLength(3);
    expect(parsed.problems).toEqual(["line 4 is not JSON"]);
  });

  it("skips an event kind a newer CodeWiki added", () => {
    const text = traceToJsonl([start()]) + JSON.stringify({ kind: "future-thing", x: 1 }) + "\n";
    const parsed = parseTrace(text);
    expect(parsed.events).toEqual([start()]);
    expect(parsed.problems).toEqual(["line 2 has an unknown kind"]);
  });

  it("refuses a different schema version whole", () => {
    const text = traceToJsonl([{ ...start(), schemaVersion: 99 } as unknown as TraceEvent, end()]);
    const parsed = parseTrace(text);
    expect(parsed.events).toEqual([]);
    expect(parsed.problems[0]).toContain("schema version 99");
  });

  it("flags a file with no trial-start", () => {
    expect(parseTrace(traceToJsonl([end()])).problems).toContain("no trial-start event");
  });
});

describe("summarizeTrial", () => {
  it("folds a complete trial", () => {
    const retry: TraceEvent = { kind: "retry", invocation: 1, round: 1, attempt: 2, cause: "rate-limit" };
    const round: TraceEvent = {
      kind: "round",
      invocation: 1,
      round: 1,
      latencyMs: 800,
      finish: "tool-calls",
      toolCalls: 2,
    };
    const rejected: TraceEvent = {
      kind: "tool",
      invocation: 1,
      round: 1,
      tool: "read_file",
      observation: { outcome: "rejected" },
      resultChars: 60,
      latencyMs: 1,
    };
    const [open, close] = invocation(1);
    const summary = summarizeTrial([
      start(),
      open,
      retry,
      round,
      read("src/a.ts"),
      rejected,
      close,
      { kind: "validation", attempt: 1, passed: true },
      end(),
    ]);

    expect(summary).toMatchObject({
      caseId: "flow-a",
      complete: true,
      success: true,
      invocations: 1,
      rounds: 1,
      retries: 1,
      toolCalls: { read_file: 2 },
      toolProblems: { rejected: 1 },
      filesRead: ["src/a.ts"],
      usage: { inputTokens: 100, outputTokens: 20 },
      terminalReasons: ["completed"],
      validationAttempts: 1,
      truncated: false,
    });
  });

  it("reduces an EvidencePack event to its size, and survives a parse round trip", () => {
    const pack = evidencePackSummary(
      selectEvidencePack({
        task: { workflow: "qa", query: "q" },
        revision: { sha: null },
        candidates: [
          { id: "p#0", kind: "page-section", location: { slug: "p" }, provenance: "t", signals: { query: 1 }, text: "abcd" },
        ],
        config: { budgetTokens: 100 },
      }),
    );
    const events: TraceEvent[] = [start(), { kind: "evidence-pack", pack }, end()];
    const parsed = parseTrace(traceToJsonl(events));
    expect(parsed.problems).toEqual([]);
    expect(summarizeTrial(parsed.events).evidence).toEqual({
      packId: pack.packId,
      budgetTokens: 100,
      usedTokens: 1,
      items: 1,
    });
    expect(summarizeTrial([start(), end()]).evidence).toBeNull();
  });

  it("keeps an Ask routing record past the cap, without the question, and reduces it", () => {
    const question = "Where is the parent-cycle check implemented?";
    const decision = decideAskRoute({
      question,
      transcriptTurns: 0,
      agent: { ...FROZEN_ASK_CONFIGURATION },
      retrieval: [{ page: "forest", score: 0.9 }],
      enabled: true,
    });
    const recorder = createTraceRecorder(1);
    recorder.record(start());
    recorder.record(read("src/a.ts"));
    recorder.record({
      kind: "ask-routing",
      routing: {
        decision,
        packId: "a".repeat(64),
        attempts: [
          { configuration: decision.configuration, outcome: "failed", cause: "timeout", durationMs: 5 },
          { configuration: { ...FROZEN_ASK_CONFIGURATION }, outcome: "failed", cause: "capacity", durationMs: 9 },
        ],
        fallback: "timeout",
      },
    });
    recorder.record(end());
    const jsonl = traceToJsonl(recorder.events());
    const parsed = parseTrace(jsonl);
    expect(parsed.problems).toEqual([]);
    // The cause that started the fallback, not the fallback's own.
    expect(summarizeTrial(parsed.events).routing).toEqual({ route: decision.route, attempts: 2, fallback: "timeout" });
    expect(jsonl).not.toContain("parent-cycle");
    expect(summarizeTrial([start(), end()]).routing).toBeNull();
  });

  it("keeps an impact plan past the cap, by Page id, and reduces it to its size", () => {
    const plan = impactTraceSummary(
      planImpact({
        revision: { before: "a", after: "b" },
        changes: [{ path: "src/pool.ts", status: "modified", symbols: { changed: ["acquire"], added: [], removed: [] } }],
        pages: [
          {
            slug: "connection-pooling",
            id: "01J0000000000000000000POOL",
            refs: [{ path: "src/pool.ts", symbol: "acquire" }],
            direct: "stale",
          },
        ],
        importers: new Map(),
      }),
    );
    const recorder = createTraceRecorder(1);
    recorder.record(start());
    recorder.record(read("src/a.ts"));
    recorder.record({ kind: "impact-plan", plan });
    recorder.record(end());
    const jsonl = traceToJsonl(recorder.events());
    const parsed = parseTrace(jsonl);
    expect(parsed.problems).toEqual([]);
    expect(summarizeTrial(parsed.events).impact).toEqual({ planId: plan.planId, selected: 1, review: 0, fallback: null });
    expect(jsonl).toContain("01J0000000000000000000POOL");
    expect(jsonl).not.toContain("connection-pooling");
    expect(summarizeTrial([start(), end()]).impact).toBeNull();
  });

  it("marks a crashed trial incomplete rather than failed", () => {
    const [open] = invocation(1);
    const summary = summarizeTrial([start(), open, read("src/a.ts")]);
    expect(summary.complete).toBe(false);
    expect(summary.success).toBeNull();
    expect(summary.toolRetrieval).toBeNull();
  });

  it("keeps a failed trial's category", () => {
    const summary = summarizeTrial([
      start(),
      ...invocation(1),
      end({ success: false, failure: "malformed-response", scores: null, toolRetrieval: { source: "unavailable" } }),
    ]);
    expect(summary).toMatchObject({ complete: true, success: false, failure: "malformed-response" });
  });
});

describe("caseStats", () => {
  it("leaves input tokens unknown unless every trial measured them", () => {
    const measured = summarizeTrial(apiTrial(["src/a.ts"]));
    const unmeasured = summarizeTrial([start(), end()]);
    expect(caseStats([measured]).meanInputTokens).toBe(100);
    expect(caseStats([measured, unmeasured]).meanInputTokens).toBeNull();
  });
});

describe("compareRuns", () => {
  it("lines two runs up case by case, keeping one-sided cases", () => {
    const a = [summarizeTrial(apiTrial(["src/a.ts"], "flow-a")), summarizeTrial(apiTrial(["x"], "flow-only-a"))];
    const b = [
      summarizeTrial(apiTrial(["src/a.ts", "src/b.ts"], "flow-a", 0)),
      summarizeTrial(apiTrial(["src/b.ts"], "flow-a", 1)),
    ];
    const rows = compareRuns(a, b);

    expect(rows.map((r) => r.caseId)).toEqual(["flow-a", "flow-only-a"]);
    expect(rows[0].a?.n).toBe(1);
    expect(rows[0].b?.n).toBe(2);
    expect(rows[0].b?.meanFilesRead).toBe(1.5);
    expect(rows[1].b).toBeNull();
  });

  it("renders each figure as a → b", () => {
    const a = [summarizeTrial(apiTrial(["src/a.ts"]))];
    const b = [summarizeTrial(apiTrial(["src/a.ts", "src/b.ts"]))];
    const text = renderComparison("run-a", "run-b", compareRuns(a, b));

    expect(text).toContain("compare run-a → run-b");
    expect(text).toContain("files read 1 → 2");
    expect(text).toContain("read R@5 1.00 → 1.00");
  });

  it("leaves a crashed trial out of the means and says so", () => {
    const crashed = summarizeTrial([start("flow-a", 1), invocation(1)[0], read("src/z.ts")]);
    const stats = caseStats([summarizeTrial(apiTrial(["src/a.ts"])), crashed]);

    expect(stats).toMatchObject({ n: 2, complete: 1, successRate: 1, meanFilesRead: 1 });
    const text = renderComparison("run-a", "run-b", compareRuns([], [summarizeTrial(apiTrial(["x"])), crashed]));
    expect(text).toContain("n — → 2 (1 incomplete)");
  });

  it("has no means when no trial completed", () => {
    const crashed = summarizeTrial([start(), invocation(1)[0]]);
    expect(caseStats([crashed])).toMatchObject({ complete: 0, successRate: null, meanRounds: null });
  });

  it("leaves read-path recall unknown unless every complete trial observed it", () => {
    const observed = summarizeTrial(apiTrial(["src/a.ts"]));
    const cli = summarizeTrial([
      start("flow-a", 1),
      ...invocation(1, "cli"),
      end({ toolRetrieval: { source: "unavailable" } }),
    ]);
    expect(caseStats([observed]).meanRecallAt5).toBe(1);
    expect(caseStats([observed, cli]).meanRecallAt5).toBeNull();
  });

  it("renders a missing side as a dash", () => {
    const text = renderComparison("run-a", "run-b", compareRuns([summarizeTrial(apiTrial(["x"]))], []));
    expect(text).toContain("n 1 → —");
  });
});

describe("renderRunTrace", () => {
  it("shows an incomplete trial as such", () => {
    const [open] = invocation(1);
    const text = renderRunTrace("run-a", [summarizeTrial([start(), open])]);
    expect(text).toContain("flow-a #1  INCOMPLETE");
  });

  it("names the read path and the retrieval", () => {
    const text = renderRunTrace("run-a", [summarizeTrial(apiTrial(["src/a.ts", "src/b.ts"]))]);
    expect(text).toContain("read path (2) src/a.ts, src/b.ts");
    expect(text).toContain("R@5 1.00");
  });
});
