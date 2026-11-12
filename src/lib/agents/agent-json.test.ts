import { describe, expect, it } from "vitest";
import { z } from "zod";
import { generateValidatedJson } from "./agent-json";
import { cancelledResult } from "./cancellation";
import { TRANSIENT_RETRY_DELAY_MS } from "./failure";
import { createFakeAgent } from "@/test/agents";

/**
 * The shared agent→JSON→validate→retry loop (COD-46), tested in isolation
 * through a fake Agent — no CLI, no real schema/prompt. Each branch (extract /
 * parse / schema / transform failure, abort, non-zero exit, exhaustion) gets a
 * case; the code-graph passes that consume it keep their own end-to-end tests.
 */

const Schema = z.object({ n: z.number() });
type S = z.infer<typeof Schema>;

describe("generateValidatedJson", () => {
  it("returns the transformed value on a clean first attempt", async () => {
    const agent = createFakeAgent({ respond: '{"n":21}' });
    const r = await generateValidatedJson<S, number>({
      cwd: process.cwd(),
      agent,
      label: "Test",
      buildPrompt: () => "p",
      requiredKey: "n",
      schema: Schema,
      transform: (d) => ({ value: d.n * 2 }),
    });
    expect(r).toEqual({ ok: true, value: 42 });
    expect(agent.calls).toHaveLength(1);
  });

  it("forwards the repository-access policy to every attempt", async () => {
    const agent = createFakeAgent({ respond: ["no json here", '{"n":5}'] });
    await generateValidatedJson<S, number>({
      cwd: process.cwd(),
      agent,
      label: "Test",
      buildPrompt: () => "p",
      requiredKey: "n",
      schema: Schema,
      transform: (d) => ({ value: d.n }),
      repositoryAccess: { mode: "none" },
    });
    expect(agent.calls).toHaveLength(2);
    for (const call of agent.calls) {
      expect(call.opts.repositoryAccess).toEqual({ mode: "none" });
    }
  });

  it("forwards attribution labels to every attempt", async () => {
    const agent = createFakeAgent({ respond: ["no json here", '{"n":5}'] });
    await generateValidatedJson<S, number>({
      cwd: process.cwd(),
      agent,
      label: "Test",
      buildPrompt: () => "p",
      requiredKey: "n",
      schema: Schema,
      transform: (d) => ({ value: d.n }),
      attribution: { stage: "scout", unit: "area:x" },
    });
    expect(agent.calls).toHaveLength(2);
    for (const call of agent.calls) {
      expect(call.opts.attribution).toEqual({ stage: "scout", unit: "area:x" });
    }
  });

  it("offers every attempt the answer schema it validates against (ADR-0070)", async () => {
    const agent = createFakeAgent({ respond: ["no json here", '{"n":5}'] });
    const r = await generateValidatedJson<S, number>({
      cwd: process.cwd(),
      agent,
      label: "Test",
      buildPrompt: () => "p",
      requiredKey: "n",
      schema: Schema,
      transform: (d) => ({ value: d.n }),
    });
    expect(r).toEqual({ ok: true, value: 5 });
    expect(agent.calls).toHaveLength(2);
    for (const call of agent.calls) {
      expect(call.opts.outputSchema).toMatchObject({
        type: "object",
        properties: { n: { type: "number" } },
        required: ["n"],
      });
    }
  });

  it("reads a natively enforced answer, which is bare JSON, as it stands", async () => {
    // What a CLI that enforced the schema prints: the document alone, even
    // when a string in it quotes a fenced block.
    const stdout = JSON.stringify({ n: 7, note: "```json\n{\"n\": 1}\n```" });
    const agent = createFakeAgent({
      respond: { stdout, invocation: { transport: "cli", terminalReason: "completed", structuredOutput: "native" } },
    });
    const r = await generateValidatedJson<S, number>({
      cwd: process.cwd(),
      agent,
      label: "Test",
      buildPrompt: () => "p",
      requiredKey: "n",
      schema: Schema,
      transform: (d) => ({ value: d.n }),
    });
    expect(r).toEqual({ ok: true, value: 7 });
  });

  it("leaves repository access unset when the caller does not choose (full default)", async () => {
    const agent = createFakeAgent({ respond: '{"n":1}' });
    await generateValidatedJson<S, number>({
      cwd: process.cwd(),
      agent,
      label: "Test",
      buildPrompt: () => "p",
      requiredKey: "n",
      schema: Schema,
      transform: (d) => ({ value: d.n }),
    });
    expect(agent.calls[0].opts).not.toHaveProperty("repositoryAccess");
  });

  it("fails immediately on a non-transient non-zero exit (no retry)", async () => {
    const agent = createFakeAgent({ respond: { stdout: "", code: 1, stderr: "boom" } });
    const r = await generateValidatedJson<S, number>({
      cwd: process.cwd(),
      agent,
      label: "Naming",
      buildPrompt: () => "p",
      requiredKey: "n",
      schema: Schema,
      transform: (d) => ({ value: d.n }),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/Naming agent exited with code 1: boom/);
    if (!r.ok) expect(r.cause).toBe("exit");
    expect(agent.calls).toHaveLength(1);
  });

  it("short-circuits to Cancelled when the signal is aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const agent = createFakeAgent({ respond: '{"n":1}' });
    const r = await generateValidatedJson<S, number>({
      cwd: process.cwd(),
      agent,
      label: "Test",
      buildPrompt: () => "p",
      requiredKey: "n",
      schema: Schema,
      transform: (d) => ({ value: d.n }),
      signal: ac.signal,
    });
    expect(r).toEqual({ ok: false, error: "Cancelled", cause: "cancelled" });
  });

  it("retries on an unextractable response, feeding the error into the next prompt", async () => {
    const agent = createFakeAgent({ respond: ["no json here", '{"n":5}'] });
    const r = await generateValidatedJson<S, number>({
      cwd: process.cwd(),
      agent,
      label: "Test",
      buildPrompt: (errs) => (errs.length ? `retry:${errs.join("|")}` : "first"),
      requiredKey: "n",
      schema: Schema,
      transform: (d) => ({ value: d.n }),
    });
    expect(r).toEqual({ ok: true, value: 5 });
    expect(agent.calls).toHaveLength(2);
    expect(agent.calls[1].prompt).toContain("Could not extract");
  });

  it("retries on invalid JSON and fails after maxAttempts", async () => {
    const agent = createFakeAgent({ respond: () => "{not valid json" });
    const r = await generateValidatedJson<S, number>({
      cwd: process.cwd(),
      agent,
      label: "Test",
      buildPrompt: () => "p",
      requiredKey: "n",
      schema: Schema,
      transform: (d) => ({ value: d.n }),
      maxAttempts: 2,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toMatch(/after 2 attempts/);
      expect(r.error).toMatch(/JSON failed to parse/);
    }
    expect(agent.calls).toHaveLength(2);
  });

  it("retries on a schema mismatch and surfaces the field path", async () => {
    const agent = createFakeAgent({ respond: () => '{"n":"not-a-number"}' });
    const r = await generateValidatedJson<S, number>({
      cwd: process.cwd(),
      agent,
      label: "Test",
      buildPrompt: () => "p",
      requiredKey: "n",
      schema: Schema,
      transform: (d) => ({ value: d.n }),
      maxAttempts: 2,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/after 2 attempts/);
    expect(agent.calls).toHaveLength(2);
  });

  it("retries when the transform rejects, then accepts a good payload", async () => {
    const agent = createFakeAgent({ respond: ['{"n":3}', '{"n":4}'] });
    const r = await generateValidatedJson<S, number>({
      cwd: process.cwd(),
      agent,
      label: "Test",
      buildPrompt: (errs) => (errs.length ? `retry:${errs.join("|")}` : "first"),
      requiredKey: "n",
      schema: Schema,
      transform: (d) => (d.n % 2 === 0 ? { value: d.n * 10 } : { errors: ["n must be even"] }),
    });
    expect(r).toEqual({ ok: true, value: 40 });
    expect(agent.calls).toHaveLength(2);
    expect(agent.calls[1].prompt).toContain("n must be even");
  });

  it("invokes onAttempt each attempt with the prior attempt's errors", async () => {
    const seen: Array<{ attempt: number; errors: string[] }> = [];
    const agent = createFakeAgent({ respond: ["nope", '{"n":1}'] });
    await generateValidatedJson<S, number>({
      cwd: process.cwd(),
      agent,
      label: "Test",
      buildPrompt: () => "p",
      requiredKey: "n",
      schema: Schema,
      transform: (d) => ({ value: d.n }),
      onAttempt: (attempt, errors) => seen.push({ attempt, errors: [...errors] }),
    });
    expect(seen).toEqual([
      { attempt: 1, errors: [] },
      { attempt: 2, errors: ["Could not extract a JSON block from the agent output."] },
    ]);
  });

  /* -------------------------------------------------------------------- */
  /* Transient transport failures: a busy provider is not a bad answer.     */
  /* -------------------------------------------------------------------- */

  const OVERLOADED = {
    stdout:
      "API Error: 529 Overloaded. This is a server-side issue, usually temporary — " +
      "try again in a moment.",
    stderr: "",
    code: 1,
  };

  it("reports the reason from stdout, which is where a CLI prints API errors", async () => {
    const agent = createFakeAgent({ respond: OVERLOADED });
    const r = await generateValidatedJson<S, number>({
      cwd: process.cwd(),
      agent,
      label: "Categorizing",
      buildPrompt: () => "p",
      requiredKey: "n",
      schema: Schema,
      transform: (d) => ({ value: d.n }),
      retryTransient: false,
    });
    expect(r.ok).toBe(false);
    // The bug this fixes: the message was "exited with code 1" and nothing else.
    if (!r.ok) expect(r.error).toBe(
      "Categorizing agent exited with code 1: " + OVERLOADED.stdout,
    );
  });

  it("retries a transient failure with the same prompt and succeeds", async () => {
    const agent = createFakeAgent({ respond: [OVERLOADED, '{"n":7}'] });
    const waits: number[] = [];
    const r = await generateValidatedJson<S, number>({
      cwd: process.cwd(),
      agent,
      label: "Categorizing",
      buildPrompt: (errs) => (errs.length ? "retry" : "first"),
      requiredKey: "n",
      schema: Schema,
      transform: (d) => ({ value: d.n }),
      transientRetryDelayMs: 10,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(r).toEqual({ ok: true, value: 7 });
    expect(waits).toEqual([10]);
    // Nothing about the request was wrong, so nothing about it changed — and the
    // validation budget is untouched.
    expect(agent.calls.map((c) => c.prompt)).toEqual(["first", "first"]);
  });

  it("retries an API invocation the adapter marked transient, and nothing else (COD-213)", async () => {
    const malformed = {
      stdout: "",
      stderr: "DeepSeek returned invalid JSON.",
      code: 1,
      invocation: {
        transport: "api" as const,
        terminalReason: "malformed-response" as const,
        transientCause: "malformed-body" as const,
      },
    };
    const run = (respond: Parameters<typeof createFakeAgent>[0]["respond"]) => {
      const agent = createFakeAgent({ respond });
      return {
        agent,
        result: generateValidatedJson<S, number>({
          cwd: process.cwd(),
          agent,
          label: "Categorizing",
          buildPrompt: () => "first",
          requiredKey: "n",
          schema: Schema,
          transform: (d) => ({ value: d.n }),
          sleep: async () => {},
        }),
      };
    };

    const retried = run([malformed, '{"n":7}']);
    expect(await retried.result).toEqual({ ok: true, value: 7 });
    expect(retried.agent.calls).toHaveLength(2);

    const { invocation: _cause, ...final } = malformed;
    void _cause;
    const terminal = run([{ ...final, invocation: { transport: "api", terminalReason: "malformed-response" } }]);
    expect((await terminal.result).ok).toBe(false);
    expect(terminal.agent.calls).toHaveLength(1);
  });

  it("does not spend the validation budget on transient retries", async () => {
    const agent = createFakeAgent({
      respond: [OVERLOADED, "no json here", OVERLOADED, '{"n":1}'],
    });
    const r = await generateValidatedJson<S, number>({
      cwd: process.cwd(),
      agent,
      label: "Test",
      buildPrompt: (errs) => (errs.length ? "retry" : "first"),
      requiredKey: "n",
      schema: Schema,
      transform: (d) => ({ value: d.n }),
      maxAttempts: 2,
      sleep: async () => {},
    });
    expect(r).toEqual({ ok: true, value: 1 });
    expect(agent.calls).toHaveLength(4);
  });

  it("retries a still-busy provider once, never twice (ADR-0007)", async () => {
    const agent = createFakeAgent({ respond: OVERLOADED });
    const waits: number[] = [];
    const r = await generateValidatedJson<S, number>({
      cwd: process.cwd(),
      agent,
      label: "Categorizing",
      buildPrompt: () => "p",
      requiredKey: "n",
      schema: Schema,
      transform: (d) => ({ value: d.n }),
      maxAttempts: 1,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(waits).toEqual([TRANSIENT_RETRY_DELAY_MS]);
    expect(agent.calls).toHaveLength(2);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/exited with code 1: API Error: 529/);
    // Still busy past the transient retries: a fallback can tell it from a
    // crash, and an overloaded provider from a broken transport.
    if (!r.ok) expect(r.cause).toBe("transient");
    if (!r.ok) expect(r.transientCause).toBe("capacity");
  });

  it("passes an API invocation's transient cause and terminal reason through", async () => {
    const respond = {
      stdout: "",
      stderr: "DeepSeek failed.",
      code: 1,
      invocation: { transport: "api" as const, terminalReason: "network-error" as const, transientCause: "network" as const },
    };
    const r = await generateValidatedJson<S, number>({
      cwd: process.cwd(),
      agent: createFakeAgent({ respond }),
      label: "Test",
      buildPrompt: () => "p",
      requiredKey: "n",
      schema: Schema,
      transform: (d) => ({ value: d.n }),
      retryTransient: false,
    });
    expect(r).toMatchObject({ ok: false, cause: "transient", transientCause: "network", terminalReason: "network-error" });
    const exit = await generateValidatedJson<S, number>({
      cwd: process.cwd(),
      agent: createFakeAgent({
        respond: { ...respond, invocation: { transport: "api" as const, terminalReason: "malformed-response" as const } },
      }),
      label: "Test",
      buildPrompt: () => "p",
      requiredKey: "n",
      schema: Schema,
      transform: (d) => ({ value: d.n }),
    });
    expect(exit).toMatchObject({ ok: false, cause: "exit", terminalReason: "malformed-response" });
    expect(exit).not.toHaveProperty("transientCause");
  });

  it("stops retrying the moment the run is cancelled", async () => {
    const ac = new AbortController();
    const agent = createFakeAgent({ respond: OVERLOADED });
    const r = await generateValidatedJson<S, number>({
      cwd: process.cwd(),
      agent,
      label: "Test",
      buildPrompt: () => "p",
      requiredKey: "n",
      schema: Schema,
      transform: (d) => ({ value: d.n }),
      sleep: async () => {
        ac.abort();
      },
      signal: ac.signal,
    });
    expect(r).toEqual({ ok: false, error: "Cancelled", cause: "cancelled" });
    // One invoke, one aborted backoff — never a second paid call.
    expect(agent.calls).toHaveLength(1);
  });

  it("reads a call a decorator cancelled as a cancellation, not an Agent failure", async () => {
    const r = await generateValidatedJson<S, number>({
      cwd: process.cwd(),
      agent: createFakeAgent({ respond: cancelledResult("codewiki: budget reached") }),
      label: "Test",
      buildPrompt: () => "p",
      requiredKey: "n",
      schema: Schema,
      transform: (d) => ({ value: d.n }),
    });
    expect(r).toEqual({ ok: false, error: "Cancelled", cause: "cancelled" });
  });

  it("announces each transient wait with the provider's own words", async () => {
    const seen: Array<{ delayMs: number; detail: string | null }> = [];
    const agent = createFakeAgent({ respond: [OVERLOADED, '{"n":2}'] });
    await generateValidatedJson<S, number>({
      cwd: process.cwd(),
      agent,
      label: "Test",
      buildPrompt: () => "p",
      requiredKey: "n",
      schema: Schema,
      transform: (d) => ({ value: d.n }),
      transientRetryDelayMs: 5,
      sleep: async () => {},
      onTransientRetry: (info) => seen.push(info),
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].delayMs).toBe(5);
    expect(seen[0].detail).toMatch(/529 Overloaded/);
  });

  it("reports each validation retry without counting the first attempt", async () => {
    const retries: string[][] = [];
    const agent = createFakeAgent({ respond: ["nope", '{"n":"bad"}', '{"n":2}'] });
    const result = await generateValidatedJson<S, number>({
      cwd: process.cwd(),
      agent,
      label: "Test",
      buildPrompt: () => "p",
      requiredKey: "n",
      schema: Schema,
      transform: (data) => ({ value: data.n }),
      maxAttempts: 3,
      onValidationRetry: (errors) => retries.push([...errors]),
    });

    expect(result).toEqual({ ok: true, value: 2 });
    expect(retries).toHaveLength(2);
    expect(retries[0][0]).toContain("Could not extract");
    expect(retries[1][0]).toContain("n:");
  });
});
