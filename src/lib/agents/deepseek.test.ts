import { describe, expect, it, vi } from "vitest";
import { createDeepSeekAgent, MAX_TOOL_ROUNDS } from "./deepseek";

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
    const agent = createDeepSeekAgent({ apiKey: "secret-key", fetchImpl, effort: "max" });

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
    const agent = createDeepSeekAgent({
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
    const agent = createDeepSeekAgent({ apiKey: "bad", fetchImpl });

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
    const agent = createDeepSeekAgent({ apiKey: "key", fetchImpl, sleep });

    const response = await agent.invoke("p");
    expect(response.stdout).toBe("ok");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(response.invocation).toMatchObject({ retries: 2, apiRounds: 1 });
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
    const agent = createDeepSeekAgent({ apiKey: "key", fetchImpl });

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
    const agent = createDeepSeekAgent({ apiKey: "key", fetchImpl, createTools });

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
    const agent = createDeepSeekAgent({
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
    const agent = createDeepSeekAgent({ apiKey: "key", fetchImpl, createTools });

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
    const agent = createDeepSeekAgent({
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
    const agent = createDeepSeekAgent({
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
    const agent = createDeepSeekAgent({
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
    const agent = createDeepSeekAgent({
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
    const agent = createDeepSeekAgent({ apiKey: "key", fetchImpl, createTools });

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
