import { describe, expect, it, vi } from "vitest";
import type { AgentTraceEvent } from "./agent";
import { createDeepSeekAgent } from "./deepseek";
import { DEFAULT_RUNTIME_POLICY } from "./runtime/policy";
import { AGENTS } from "@/lib/agents/catalog";
import { repositoryToolSet } from "./repository-tools";

const MAX_TOOL_ROUNDS = DEFAULT_RUNTIME_POLICY.maxToolRounds;

/** The catalog's DeepSeek facts, as resolution hands them to the adapter. */
const DEEPSEEK_API = AGENTS.find((entry) => entry.id === "deepseek")!.api!;
const DEEPSEEK = { api: DEEPSEEK_API, model: DEEPSEEK_API.defaultModel };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const completion = (content: string, usage?: object) =>
  json({
    choices: [{ finish_reason: "stop", message: { role: "assistant", content } }],
    ...(usage ? { usage } : {}),
  });

describe("createDeepSeekAgent", () => {
  it("turns thinking mode off for effort none, and sends no reasoning effort", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return completion("answer");
    }) as typeof fetch;
    const agent = createDeepSeekAgent({ ...DEEPSEEK, apiKey: "k", fetchImpl, effort: "none" });
    await agent.invoke("q", { cwd: "/repo" });
    expect(bodies[0]).toMatchObject({ thinking: { type: "disabled" } });
    expect(bodies[0]).not.toHaveProperty("reasoning_effort");
    expect(agent.effort).toBe("none");
  });

  it("calls Chat Completions and returns provider-measured usage", async () => {
    const requests: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      return completion("final page", {
        prompt_tokens: 100,
        completion_tokens: 20,
        prompt_cache_hit_tokens: 40,
        completion_tokens_details: { reasoning_tokens: 8 },
      });
    }) as typeof fetch;
    const chunks: string[] = [];
    const agent = createDeepSeekAgent({ ...DEEPSEEK, apiKey: "secret-key", fetchImpl, effort: "max" });

    const response = await agent.invoke("write it", {
      cwd: "/repo",
      onChunk: (chunk) => chunks.push(chunk),
    });

    expect(response).toEqual({
      stdout: "final page",
      stderr: "",
      code: 0,
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 40,
        reasoningTokens: 8,
      },
      invocation: {
        transport: "api",
        terminalReason: "completed",
        apiRounds: 1,
        toolCalls: {},
        retries: 0,
        requestChars: "write it".length,
        responseChars: "final page".length,
        toolResultChars: 0,
      },
    });
    expect(chunks).toEqual(["final page"]);
    expect(requests[0].url).toBe("https://api.deepseek.com/chat/completions");
    expect(new Headers(requests[0].init?.headers).get("Authorization")).toBe(
      "Bearer secret-key",
    );
    const body = JSON.parse(String(requests[0].init?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      model: "deepseek-v4-flash",
      tool_choice: "auto",
      thinking: { type: "enabled" },
      reasoning_effort: "max",
    });
    expect(body.messages).toEqual([
      expect.objectContaining({ role: "system" }),
      { role: "user", content: "write it" },
    ]);
    expect(body.tools).toEqual([
      expect.objectContaining({
        type: "function",
        function: expect.objectContaining({ name: "list_files" }),
      }),
      expect.any(Object),
      expect.any(Object),
    ]);
  });

  it("executes tools and replays reasoning_content in the stateless transcript", async () => {
    const bodies: Record<string, unknown>[] = [];
    let request = 0;
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      request += 1;
      if (request === 1) {
        return json({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                reasoning_content: "inspect the cited file",
                tool_calls: [
                  {
                    id: "call-1",
                    type: "function",
                    function: { name: "read_file", arguments: '{"path":"src/a.ts"}' },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 4 },
        });
      }
      return completion("grounded answer", {
        prompt_tokens: 20,
        completion_tokens: 6,
      });
    }) as typeof fetch;
    const execute = vi.fn(async () => '{"ok":true,"body":"export const a = 1"}');
    const agent = createDeepSeekAgent({ ...DEEPSEEK,
      apiKey: "key",
      fetchImpl,
      createTools: () => ({ execute }),
    });

    const response = await agent.invoke("inspect", { cwd: "/repo" });

    expect(response.stdout).toBe("grounded answer");
    expect(response.usage).toMatchObject({ inputTokens: 30, outputTokens: 10 });
    expect(execute).toHaveBeenCalledWith("read_file", '{"path":"src/a.ts"}');
    // Telemetry attributes the run by round and tool name — counts only.
    expect(response.invocation).toMatchObject({
      transport: "api",
      terminalReason: "completed",
      apiRounds: 2,
      toolCalls: { read_file: 1 },
      toolResultChars: '{"ok":true,"body":"export const a = 1"}'.length,
    });
    expect(bodies[1].messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          reasoning_content: "inspect the cited file",
          tool_calls: expect.any(Array),
        }),
        expect.objectContaining({ role: "tool", tool_call_id: "call-1" }),
      ]),
    );
  });

  it("maps provider auth failures without retrying", async () => {
    const fetchImpl = vi.fn(async () =>
      json({ error: { message: "Authentication Fails" } }, 401),
    ) as typeof fetch;
    const agent = createDeepSeekAgent({ ...DEEPSEEK, apiKey: "bad", fetchImpl });

    const response = await agent.invoke("p");

    expect(response.code).toBe(1);
    expect(response.stderr).toMatch(/authentication failed/i);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("retries transient provider failures with bounded backoff", async () => {
    let request = 0;
    const fetchImpl = vi.fn(async () => {
      request += 1;
      return request < 3
        ? json({ error: { message: "busy" } }, 503)
        : completion("ok");
    }) as typeof fetch;
    const sleep = vi.fn(async () => {});
    const agent = createDeepSeekAgent({ ...DEEPSEEK, apiKey: "key", fetchImpl, sleep });

    const response = await agent.invoke("p");
    expect(response.stdout).toBe("ok");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(response.invocation).toMatchObject({ retries: 2, apiRounds: 1 });
  });

  it("retries a 2xx body that is not JSON, and completes (COD-213)", async () => {
    let request = 0;
    const fetchImpl = vi.fn(async () => {
      request += 1;
      return request === 1
        ? new Response('{"choices":[{"message":{"content":"trunc', { status: 200 })
        : completion("ok");
    }) as typeof fetch;
    const events: AgentTraceEvent[] = [];
    const agent = createDeepSeekAgent({ ...DEEPSEEK, apiKey: "key", fetchImpl, sleep: async () => {} });

    const response = await agent.invoke("p", { onTraceEvent: (e) => events.push(e) });

    expect(response).toMatchObject({ code: 0, stdout: "ok" });
    expect(response.invocation).toMatchObject({ retries: 1, apiRounds: 1 });
    expect(response.invocation?.transientCause).toBeUndefined();
    expect(events).toContainEqual({ kind: "retry", round: 1, attempt: 1, cause: "malformed-body" });
  });

  it("reports an unreadable body that outlasts its retries as transient", async () => {
    const fetchImpl = vi.fn(async () => new Response("<html>gateway</html>", { status: 200 })) as typeof fetch;
    const agent = createDeepSeekAgent({ ...DEEPSEEK, apiKey: "key", fetchImpl, sleep: async () => {} });

    const response = await agent.invoke("p");

    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(response).toMatchObject({ code: 1, stderr: "DeepSeek returned invalid JSON." });
    expect(response.invocation).toMatchObject({
      terminalReason: "malformed-response",
      transientCause: "malformed-body",
      retries: 2,
    });
  });

  it("retries an insufficient-capacity finish, counting the billed usage", async () => {
    let request = 0;
    const fetchImpl = vi.fn(async () => {
      request += 1;
      return request === 1
        ? json({
            choices: [{ finish_reason: "insufficient_system_resource", message: { content: "" } }],
            usage: { prompt_tokens: 7, completion_tokens: 0 },
          })
        : completion("ok", { prompt_tokens: 10, completion_tokens: 2 });
    }) as typeof fetch;
    const agent = createDeepSeekAgent({ ...DEEPSEEK, apiKey: "key", fetchImpl, sleep: async () => {} });

    const response = await agent.invoke("p");

    expect(response).toMatchObject({ code: 0, stdout: "ok" });
    expect(response.usage).toMatchObject({ inputTokens: 17, outputTokens: 2 });
  });

  it("marks only transient exhaustion as transient", async () => {
    const exhausted = await createDeepSeekAgent({ ...DEEPSEEK,
      apiKey: "key",
      fetchImpl: vi.fn(async () => json({ error: { message: "busy" } }, 429)) as typeof fetch,
      sleep: async () => {},
    }).invoke("p");
    expect(exhausted.invocation).toMatchObject({
      terminalReason: "provider-error",
      transientCause: "rate-limit",
    });
    expect(exhausted.stderr).toMatch(/rate or concurrency limit/);

    const offline = await createDeepSeekAgent({ ...DEEPSEEK,
      apiKey: "key",
      fetchImpl: vi.fn(async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch,
      sleep: async () => {},
    }).invoke("p");
    expect(offline.invocation).toMatchObject({ terminalReason: "network-error", transientCause: "network" });

    const auth = await createDeepSeekAgent({ ...DEEPSEEK,
      apiKey: "key",
      fetchImpl: vi.fn(async () => json({ error: { message: "no" } }, 401)) as typeof fetch,
    }).invoke("p");
    expect(auth.invocation?.transientCause).toBeUndefined();

    // A readable 200 with no choice is the response being wrong, not the
    // transfer: final, and not retried.
    const noChoice = vi.fn(async () => json({ choices: [] })) as typeof fetch;
    const empty = await createDeepSeekAgent({ ...DEEPSEEK, apiKey: "key", fetchImpl: noChoice }).invoke("p");
    expect(noChoice).toHaveBeenCalledTimes(1);
    expect(empty.invocation).toMatchObject({ terminalReason: "malformed-response" });
    expect(empty.invocation?.transientCause).toBeUndefined();
  });

  it("rejects truncated output instead of passing partial generated content", async () => {
    const fetchImpl = vi.fn(async () =>
      json({
        choices: [
          { finish_reason: "length", message: { role: "assistant", content: "partial" } },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 64_000 },
      }),
    ) as typeof fetch;
    const agent = createDeepSeekAgent({ ...DEEPSEEK, apiKey: "key", fetchImpl });

    expect(await agent.invoke("p")).toMatchObject({
      stdout: "",
      code: 1,
      stderr: expect.stringMatching(/output-token limit/i),
    });
  });

  it("sends no repository tools or repository system instruction under a none policy", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return completion("self-contained answer");
    }) as typeof fetch;
    const createTools = vi.fn(() => ({ execute: async () => "" }));
    const agent = createDeepSeekAgent({ ...DEEPSEEK, apiKey: "key", fetchImpl, createTools });

    const response = await agent.invoke("merge these summaries", {
      cwd: "/repo",
      repositoryAccess: { mode: "none" },
    });

    expect(response.stdout).toBe("self-contained answer");
    expect(createTools).not.toHaveBeenCalled();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toHaveProperty("tools");
    expect(bodies[0]).not.toHaveProperty("tool_choice");
    const system = (bodies[0].messages as Array<{ role: string; content: string }>)[0];
    expect(system.role).toBe("system");
    expect(system.content).not.toMatch(/repository/i);
    expect(system.content).not.toMatch(/tool/i);
  });

  it("fails a none invocation that still returns a tool call, executing nothing", async () => {
    const fetchImpl = vi.fn(async () =>
      json({
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call-1",
                  type: "function",
                  function: { name: "read_file", arguments: '{"path":"src/a.ts"}' },
                },
              ],
            },
          },
        ],
      }),
    ) as typeof fetch;
    const execute = vi.fn(async () => "");
    const agent = createDeepSeekAgent({ ...DEEPSEEK,
      apiKey: "key",
      fetchImpl,
      createTools: () => ({ execute }),
    });

    const response = await agent.invoke("p", { repositoryAccess: { mode: "none" } });

    expect(response.code).toBe(1);
    expect(response.stderr).toMatch(/no tools/i);
    expect(execute).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(response.invocation).toMatchObject({ terminalReason: "policy-violation" });
  });

  it("threads the scoped allowlist into the tool executor", async () => {
    const fetchImpl = vi.fn(async () => completion("ok")) as typeof fetch;
    const createTools = vi.fn(() => ({ execute: async () => "" }));
    const agent = createDeepSeekAgent({ ...DEEPSEEK, apiKey: "key", fetchImpl, createTools });

    await agent.invoke("scout", {
      cwd: "/repo",
      repositoryAccess: { mode: "scoped", paths: ["src/a.ts", "src/auth"] },
    });

    expect(createTools).toHaveBeenCalledWith("/repo", ["src/a.ts", "src/auth"]);
  });

  const toolCallResponse = (round: number) =>
    json({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: `call-${round}`,
                type: "function",
                function: { name: "list_files", arguments: "{}" },
              },
            ],
          },
        },
      ],
    });

  it("obtains a final answer without tools once the round budget is exhausted", async () => {
    const bodies: Record<string, unknown>[] = [];
    let request = 0;
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      request += 1;
      return request <= MAX_TOOL_ROUNDS
        ? toolCallResponse(request)
        : completion("answer from collected evidence");
    }) as typeof fetch;
    const execute = vi.fn(async () => '{"ok":true,"files":[]}');
    const agent = createDeepSeekAgent({ ...DEEPSEEK,
      apiKey: "key",
      fetchImpl,
      createTools: () => ({ execute }),
    });

    const response = await agent.invoke("explore", { cwd: "/repo" });

    expect(response.stdout).toBe("answer from collected evidence");
    // Exactly the budgeted tool rounds executed; the final round forbids tools.
    expect(execute).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS);
    expect(fetchImpl).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS + 1);
    expect(response.invocation).toMatchObject({
      terminalReason: "completed",
      apiRounds: MAX_TOOL_ROUNDS + 1,
      toolCalls: { list_files: MAX_TOOL_ROUNDS },
    });
    const final = bodies[MAX_TOOL_ROUNDS];
    expect(final.tool_choice).toBe("none");
    const messages = final.messages as Array<{ role: string; content?: string }>;
    expect(messages[messages.length - 1]).toMatchObject({
      role: "user",
      content: expect.stringMatching(/budget is exhausted/i),
    });
  });

  it("fails explicitly when the final no-tools round produces no answer", async () => {
    let request = 0;
    const fetchImpl = vi.fn(async () => {
      request += 1;
      return request <= MAX_TOOL_ROUNDS
        ? toolCallResponse(request)
        : json({
            choices: [
              { finish_reason: "stop", message: { role: "assistant", content: "" } },
            ],
          });
    }) as typeof fetch;
    const execute = vi.fn(async () => '{"ok":true,"files":[]}');
    const agent = createDeepSeekAgent({ ...DEEPSEEK,
      apiKey: "key",
      fetchImpl,
      createTools: () => ({ execute }),
    });

    const response = await agent.invoke("explore", { cwd: "/repo" });

    expect(response.code).toBe(1);
    expect(response.stderr).toMatch(/tool budget/i);
    // The budget-exhausted failure never initiated another repository call.
    expect(execute).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS);
    // Telemetry names the failure so the Plan summary can attribute it.
    expect(response.invocation).toMatchObject({
      terminalReason: "tool-budget-exhausted",
      apiRounds: MAX_TOOL_ROUNDS + 1,
    });
  });

  it("maps cancellation during the tool loop to the Agent exit code", async () => {
    const controller = new AbortController();
    let request = 0;
    const fetchImpl = vi.fn(async () => {
      request += 1;
      if (request === 2) {
        controller.abort();
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      }
      return toolCallResponse(request);
    }) as typeof fetch;
    const agent = createDeepSeekAgent({ ...DEEPSEEK,
      apiKey: "key",
      fetchImpl,
      createTools: () => ({ execute: async () => "{}" }),
    });

    expect(
      await agent.invoke("explore", { cwd: "/repo", signal: controller.signal }),
    ).toMatchObject({
      code: 143,
      invocation: expect.objectContaining({ terminalReason: "cancelled" }),
    });
  });

  it("maps cancellation to the existing Agent exit code", async () => {
    const controller = new AbortController();
    controller.abort();
    const agent = createDeepSeekAgent({ ...DEEPSEEK,
      apiKey: "key",
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });
    expect(await agent.invoke("p", { signal: controller.signal })).toMatchObject({
      code: 143,
    });
  });

  it("an injected toolset replaces the repository tools wholesale (ADR-0052)", async () => {
    const bodies: Record<string, unknown>[] = [];
    let round = 0;
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      round += 1;
      if (round === 1) {
        return json({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "c1",
                    type: "function",
                    function: { name: "search_wiki", arguments: '{"query":"drift"}' },
                  },
                ],
              },
            },
          ],
        });
      }
      return completion('{"answer":"done"}');
    }) as typeof fetch;

    const execute = vi.fn(async () => '{"hits":[]}');
    const createTools = vi.fn();
    const agent = createDeepSeekAgent({ ...DEEPSEEK, apiKey: "key", fetchImpl, createTools });

    const response = await agent.invoke("q", {
      toolset: {
        definitions: [
          {
            type: "function",
            function: {
              name: "search_wiki",
              description: "d",
              parameters: { type: "object", properties: {} },
            },
          },
        ],
        systemInstruction: "Ask instruction",
        execute,
      },
    });

    expect(response.code).toBe(0);
    // The toolset's definitions and system instruction travel; the repository
    // executor is never constructed.
    const declared = (bodies[0].tools as { function: { name: string } }[]).map(
      (t) => t.function.name,
    );
    expect(declared).toEqual(["search_wiki"]);
    const system = (bodies[0].messages as { role: string; content: string }[])[0];
    expect(system.content).toBe("Ask instruction");
    expect(createTools).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledWith("search_wiki", '{"query":"drift"}');
    expect(response.invocation?.toolCalls).toEqual({ search_wiki: 1 });
  });
});

describe("createDeepSeekAgent repository tool sets (COD-211)", () => {
  const toolNames = async (repositoryTools?: "baseline" | "symbols") => {
    let body: Record<string, unknown> = {};
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return completion("ok");
    }) as typeof fetch;
    await createDeepSeekAgent({
      ...DEEPSEEK,
      apiKey: "k",
      fetchImpl,
      ...(repositoryTools ? { repositoryTools: repositoryToolSet(repositoryTools) } : {}),
    }).invoke("p", {
      cwd: "/repo",
    });
    return (body.tools as { function: { name: string } }[]).map((tool) => tool.function.name);
  };

  it("declares the frozen baseline set by default", async () => {
    expect(await toolNames()).toEqual(["list_files", "search_text", "read_file"]);
  });

  it("adds the symbol tools when asked, and nothing else changes", async () => {
    expect(await toolNames("symbols")).toEqual([
      "list_files",
      "search_text",
      "read_file",
      "find_symbol",
      "read_symbol",
      "find_references",
    ]);
  });
});

describe("createDeepSeekAgent trace events (COD-209)", () => {
  const toolRound = (calls: { id: string; name: string; args: string }[]) =>
    json({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: null,
            reasoning_content: "secret reasoning",
            tool_calls: calls.map((call) => ({
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: call.args },
            })),
          },
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 4 },
    });

  it("emits each round, retry and tool call, with no argument or result text", async () => {
    let request = 0;
    const fetchImpl = vi.fn(async () => {
      request += 1;
      if (request === 1) return json({}, 429);
      if (request === 2) {
        return toolRound([
          { id: "1", name: "read_file", args: '{"path":"src/a.ts"}' },
          { id: "2", name: "search_text", args: '{"query":"private needle"}' },
          { id: "3", name: "invented_tool", args: "{}" },
        ]);
      }
      return completion("answer", { prompt_tokens: 20, completion_tokens: 6 });
    }) as typeof fetch;
    const results: Record<string, string> = {
      read_file: JSON.stringify({
        ok: true,
        window: { path: "src/a.ts", startLine: 1, endLine: 3, body: "source text", truncated: false },
      }),
      search_text: JSON.stringify({
        ok: true,
        matches: [{ path: "src/b.ts", line: 2, text: "private needle" }],
        truncated: false,
      }),
      invented_tool: JSON.stringify({ ok: false, error: "Unknown repository tool: invented_tool" }),
    };
    const events: AgentTraceEvent[] = [];
    const agent = createDeepSeekAgent({ ...DEEPSEEK,
      apiKey: "key",
      fetchImpl,
      sleep: async () => {},
      createTools: () => ({ execute: async (name) => results[name] }),
    });

    const response = await agent.invoke("go", { onTraceEvent: (event) => events.push(event) });

    expect(response.code).toBe(0);
    expect(events.map((event) => event.kind)).toEqual(["retry", "round", "tool", "tool", "tool", "round"]);
    expect(events[0]).toEqual({ kind: "retry", round: 1, attempt: 1, cause: "rate-limit" });
    expect(events[1]).toMatchObject({
      kind: "round",
      round: 1,
      finish: "tool-calls",
      toolCalls: 3,
      usage: { inputTokens: 10, outputTokens: 4 },
    });
    expect(events[2]).toMatchObject({
      kind: "tool",
      round: 1,
      tool: "read_file",
      observation: { outcome: "ok", read: [{ path: "src/a.ts", lines: [1, 3] }] },
      resultChars: results.read_file.length,
    });
    expect(events[3]).toMatchObject({ tool: "search_text", observation: { outcome: "ok", items: 1 } });
    expect(events[4]).toMatchObject({ tool: "other", observation: { outcome: "unknown-tool" } });
    expect(events[5]).toMatchObject({ kind: "round", round: 2, finish: "answer", toolCalls: 0 });
    const serialized = JSON.stringify(events);
    for (const text of ["private needle", "source text", "secret reasoning", "invented_tool"]) {
      expect(serialized).not.toContain(text);
    }
  });

  it("never lets a throwing receiver end the invocation", async () => {
    const fetchImpl = vi.fn(async () =>
      completion("answer", { prompt_tokens: 1, completion_tokens: 1 }),
    ) as typeof fetch;
    const agent = createDeepSeekAgent({ ...DEEPSEEK, apiKey: "key", fetchImpl });

    const response = await agent.invoke("go", {
      onTraceEvent: () => {
        throw new Error("sink is broken");
      },
    });

    expect(response).toMatchObject({ code: 0, stdout: "answer" });
  });

  it("records a network retry, and a round that ended the invocation as other", async () => {
    let request = 0;
    const fetchImpl = vi.fn(async () => {
      request += 1;
      if (request === 1) throw new Error("socket hang up");
      return json({ choices: [{ finish_reason: "length", message: { content: "partial" } }] });
    }) as typeof fetch;
    const events: AgentTraceEvent[] = [];
    const agent = createDeepSeekAgent({ ...DEEPSEEK, apiKey: "key", fetchImpl, sleep: async () => {} });

    const response = await agent.invoke("go", {
      repositoryAccess: { mode: "none" },
      onTraceEvent: (event) => events.push(event),
    });

    expect(response.invocation?.terminalReason).toBe("output-limit");
    expect(events).toEqual([
      { kind: "retry", round: 1, attempt: 1, cause: "network" },
      expect.objectContaining({ kind: "round", round: 1, finish: "other", toolCalls: 0 }),
    ]);
    expect(events[1]).not.toHaveProperty("usage");
  });

  it("asks an injected toolset to observe its own calls", async () => {
    let request = 0;
    const fetchImpl = vi.fn(async () => {
      request += 1;
      return request === 1
        ? toolRound([{ id: "1", name: "get_page", args: '{"slug":"a"}' }])
        : completion("answer");
    }) as typeof fetch;
    const observe = vi.fn(() => ({ outcome: "ok" as const, items: 7 }));
    const events: AgentTraceEvent[] = [];
    const agent = createDeepSeekAgent({ ...DEEPSEEK, apiKey: "key", fetchImpl });

    await agent.invoke("go", {
      toolset: {
        definitions: [
          { type: "function", function: { name: "get_page", description: "d", parameters: {} } },
        ],
        execute: async () => '{"ok":true}',
        observe,
      },
      onTraceEvent: (event) => events.push(event),
    });

    expect(observe).toHaveBeenCalledWith("get_page", '{"slug":"a"}', '{"ok":true}');
    expect(events.find((event) => event.kind === "tool")).toMatchObject({
      tool: "get_page",
      observation: { outcome: "ok", items: 7 },
    });
  });
});
