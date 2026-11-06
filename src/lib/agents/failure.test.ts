import { describe, expect, it } from "vitest";
import type { AgentResult } from "./agent";
import { AgentCancelledError, isCancellation } from "./cancellation";
import {
  AGENT_FAILURE_DETAIL_CHARS,
  agentExitMessage,
  agentFailureDetail,
  invokeWithTransientRetry,
  isTransientAgentFailure,
  TRANSIENT_RETRY_DELAY_MS,
  transientAgentCause,
} from "./failure";

/**
 * The observed failure this module exists for: Claude Code prints an API error
 * to stdout and exits 1 with an empty stderr. Both halves are pinned against
 * that exact string.
 */
const OVERLOADED_529 =
  "API Error: 529 Overloaded. This is a server-side issue, usually temporary — " +
  "try again in a moment. If it persists, check https://status.claude.com.\n";

/**
 * Codex's stderr on a capacity refusal (0.146, observed 2026-09-21): banner,
 * echoed prompt, then the reason — twice. Trimmed; the shape is what matters.
 */
const CODEX_AT_CAPACITY = [
  "OpenAI Codex v0.146.0",
  "--------",
  "workdir: C:\\repo",
  "model: gpt-5.6-sol",
  "--------",
  "user",
  "Document the capacity pool: what happens when the Selected model is at capacity?",
  "ERROR: Selected model is at capacity. Please try a different model.",
  "ERROR: Selected model is at capacity. Please try a different model.",
].join("\n");

describe("agentFailureDetail", () => {
  it("reports Codex's ERROR lines rather than its banner", () => {
    expect(agentFailureDetail({ stdout: "", stderr: CODEX_AT_CAPACITY })).toBe(
      "ERROR: Selected model is at capacity. Please try a different model.",
    );
  });

  it("prefers stderr when the process wrote any", () => {
    expect(agentFailureDetail({ stdout: "product output", stderr: "  boom  " })).toBe(
      "boom",
    );
  });

  it("falls back to stdout, which is where a CLI prints provider errors", () => {
    expect(agentFailureDetail({ stdout: OVERLOADED_529, stderr: "" })).toBe(
      OVERLOADED_529.trim(),
    );
  });

  it("returns null when the process said nothing at all", () => {
    expect(agentFailureDetail({ stdout: "   ", stderr: "" })).toBeNull();
    expect(agentFailureDetail({})).toBeNull();
  });

  it("keeps stderr's head and stdout's tail — where each puts its error", () => {
    const long = "x".repeat(AGENT_FAILURE_DETAIL_CHARS * 2);
    const fromStderr = agentFailureDetail({ stderr: `${long}END` });
    expect(fromStderr?.endsWith("…")).toBe(true);
    expect(fromStderr).not.toContain("END");

    const fromStdout = agentFailureDetail({ stdout: `${long}END` });
    expect(fromStdout?.startsWith("…")).toBe(true);
    expect(fromStdout?.endsWith("END")).toBe(true);
  });

  it("bounds the detail so a diagnostic stays loggable", () => {
    const detail = agentFailureDetail({ stderr: "y".repeat(10_000) });
    expect(detail!.length).toBeLessThanOrEqual(AGENT_FAILURE_DETAIL_CHARS + 1);
  });
});

describe("isTransientAgentFailure", () => {
  it("recognises the 529 the CLI prints to stdout", () => {
    expect(isTransientAgentFailure({ stdout: OVERLOADED_529, stderr: "", code: 1 })).toBe(
      true,
    );
  });

  it.each([
    ["API Error: 429 rate limited", 1],
    ["Error: socket hang up", 1],
    ["request failed: ECONNRESET", 1],
    ["upstream returned status 503", 1],
    ['{"type":"error","error":{"type":"overloaded_error"}}', 1],
    ["Too Many Requests", 1],
    ["Service Unavailable", 1],
  ])("treats %s as transient", (text, code) => {
    expect(isTransientAgentFailure({ stdout: "", stderr: text, code })).toBe(true);
  });

  it.each([
    "Invalid model name 'opus-9'",
    "Error: prompt is too long",
    "Claude AI usage limit reached|1787553600",
    "no such file or directory",
  ])("does not retry %s", (text) => {
    expect(isTransientAgentFailure({ stdout: "", stderr: text, code: 1 })).toBe(false);
  });

  it("is never transient on a clean exit or a cancellation", () => {
    expect(isTransientAgentFailure({ stdout: OVERLOADED_529, stderr: "", code: 0 })).toBe(
      false,
    );
    // 143 is our own SIGTERM; null means a signal killed the child.
    expect(isTransientAgentFailure({ stdout: OVERLOADED_529, stderr: "", code: 143 })).toBe(
      false,
    );
    expect(isTransientAgentFailure({ stdout: OVERLOADED_529, stderr: "", code: null })).toBe(
      false,
    );
  });

  it("retries Codex's capacity refusal, but not the same words inside the echoed prompt", () => {
    expect(isTransientAgentFailure({ stdout: "", stderr: CODEX_AT_CAPACITY, code: 1 })).toBe(true);
    const promptOnly = CODEX_AT_CAPACITY.split("\n").filter((line) => !line.startsWith("ERROR:")).join("\n");
    expect(isTransientAgentFailure({ stdout: "", stderr: `${promptOnly}\nERROR: Invalid model`, code: 1 })).toBe(false);
  });

  it("ignores the agent's own prose about rate limits", () => {
    // A Page documenting `capacity.ts` legitimately says all of this. Only the
    // *tail* of stdout is read, and only with error framing — so a crash that
    // happens to have produced this text is not mistaken for a busy provider.
    const page = [
      "# Agent capacity pool",
      "",
      "The pool exists because providers return 529 when overloaded and 429 when",
      "the account is over its rate limit. Callers see `Service unavailable` and",
      "retry. See ECONNRESET handling below.",
      "",
      `${"filler. ".repeat(200)}`,
      "The pool never widens its own limit.",
    ].join("\n");
    expect(isTransientAgentFailure({ stdout: page, stderr: "", code: 1 })).toBe(false);
  });

  it("decides an API invocation by its transient cause, not its prose (COD-213)", () => {
    // DeepSeek's curated English matches none of the CLI patterns.
    const busy = {
      stdout: "",
      stderr: "DeepSeek rate or concurrency limit was reached.",
      code: 1,
      invocation: { transport: "api" as const, transientCause: "rate-limit" as const },
    };
    expect(isTransientAgentFailure(busy)).toBe(true);
    expect(
      isTransientAgentFailure({
        stdout: "",
        stderr: "DeepSeek returned invalid JSON.",
        code: 1,
        invocation: { transport: "api", transientCause: "malformed-body" },
      }),
    ).toBe(true);

    // Without a cause it is final, even when its text would match a pattern.
    expect(
      isTransientAgentFailure({
        stdout: "",
        stderr: "Service Unavailable",
        code: 1,
        invocation: { transport: "api" },
      }),
    ).toBe(false);
    // Cancellation stays final whatever the telemetry says.
    expect(isTransientAgentFailure({ ...busy, code: 143 })).toBe(false);
  });

  it("still reads a CLI invocation's text", () => {
    expect(
      isTransientAgentFailure({
        stdout: "",
        stderr: "API Error: 529",
        code: 1,
        invocation: { transport: "cli" },
      }),
    ).toBe(true);
  });
});

describe("transientAgentCause", () => {
  // Ask routing (COD-208) reads these to tell an overloaded provider from a broken transport.
  it.each([
    [OVERLOADED_529, "capacity"],
    ['{"type":"error","error":{"type":"overloaded_error"}}', "capacity"],
    [CODEX_AT_CAPACITY, "capacity"],
    ["API Error: 429 rate limited", "rate-limit"],
    ["Too Many Requests", "rate-limit"],
    ["upstream returned status 503", "unavailable"],
    ["API Error: 500 Internal Server Error", "unavailable"],
    ["Service Unavailable", "unavailable"],
    ["Error: socket hang up", "network"],
    ["request failed: ECONNRESET", "network"],
    ["API Error: 408 Request Timeout", "network"],
  ] as const)("reads %j from a CLI's text as %s", (text, cause) => {
    expect(transientAgentCause({ stdout: "", stderr: text, code: 1 })).toBe(cause);
  });

  it("takes an API invocation's own cause, and is null whenever the failure is not transient", () => {
    expect(
      transientAgentCause({
        stderr: "DeepSeek failed.",
        code: 1,
        invocation: { transport: "api", transientCause: "malformed-body" },
      }),
    ).toBe("malformed-body");
    expect(transientAgentCause({ stderr: "DeepSeek failed.", code: 1, invocation: { transport: "api" } })).toBeNull();
    expect(transientAgentCause({ stdout: "", stderr: "Error: prompt is too long", code: 1 })).toBeNull();
    expect(transientAgentCause({ stdout: OVERLOADED_529, stderr: "", code: 143 })).toBeNull();
  });
});

describe("agentExitMessage", () => {
  it("names the Agent, its exit code and the reason it gave", () => {
    expect(agentExitMessage("Survey agent", { stdout: OVERLOADED_529, stderr: "", code: 1 })).toBe(
      `Survey agent exited with code 1: ${OVERLOADED_529.trim()}`,
    );
    expect(agentExitMessage("Agent", { stdout: "", stderr: "", code: 2 })).toBe("Agent exited with code 2");
  });
});

describe("invokeWithTransientRetry", () => {
  const busy: AgentResult = { stdout: OVERLOADED_529, stderr: "", code: 1 };
  const scripted = (...results: AgentResult[]) => {
    const calls: number[] = [];
    return {
      calls,
      invoke: async () => {
        calls.push(calls.length);
        return results[Math.min(calls.length - 1, results.length - 1)];
      },
    };
  };

  it("retries a busy provider exactly once, after the pause", async () => {
    const agent = scripted(busy);
    const waits: number[] = [];
    const result = await invokeWithTransientRetry(agent.invoke, {
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(result).toBe(busy);
    expect(agent.calls).toHaveLength(2);
    expect(waits).toEqual([TRANSIENT_RETRY_DELAY_MS]);
  });

  it("never retries a crash, or anything when retries are off", async () => {
    const crash = scripted({ stdout: "", stderr: "Error: prompt is too long", code: 1 });
    await invokeWithTransientRetry(crash.invoke, { sleep: async () => {} });
    expect(crash.calls).toHaveLength(1);
    const off = scripted(busy);
    await invokeWithTransientRetry(off.invoke, { retries: 0, sleep: async () => {} });
    expect(off.calls).toHaveLength(1);
  });

  it("reads a cancel during the pause, or a cancellation thrown, as a cancelled result", async () => {
    const controller = new AbortController();
    const agent = scripted(busy);
    const paused = await invokeWithTransientRetry(agent.invoke, {
      signal: controller.signal,
      sleep: async () => controller.abort(),
    });
    expect(isCancellation(paused)).toBe(true);
    expect(agent.calls).toHaveLength(1);

    const thrown = await invokeWithTransientRetry(async () => {
      throw new AgentCancelledError();
    });
    expect(isCancellation(thrown)).toBe(true);
    await expect(
      invokeWithTransientRetry(async () => {
        throw new Error("spawn failed");
      }),
    ).rejects.toThrow("spawn failed");
  });
});
