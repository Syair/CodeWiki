import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AgentStructuredOutputConfig } from "./catalog";
import { createCliAgent } from "./cli-agent";
import type { AgentStatus } from "./detect";
import { answerSchemaOf } from "./structured-output";

describe("createCliAgent", () => {
  it("throws if the agent is not available", () => {
    const status: AgentStatus = {
      id: "ghost",
      name: "Ghost",
      transport: "cli",
      binary: "ghost",
      available: false,
      path: null,
      version: null,
      invokeArgs: [],
    };
    expect(() => createCliAgent(status)).toThrow(/not available/);
  });

  it("exposes only invocation identity from the status", () => {
    const status: AgentStatus = {
      id: "claude",
      name: "Claude",
      transport: "cli",
      binary: "claude",
      available: true,
      path: "/usr/bin/claude",
      version: "1.2.3",
      invokeArgs: ["-p"],
    };
    const agent = createCliAgent(status);
    expect(agent.id).toBe("claude");
    expect(agent.version).toBe("1.2.3");
    expect(agent.model).toBeNull();
    expect(agent.effort).toBeNull();
    // The port hides detection internals but exposes the bound run identity.
    expect(Object.keys(agent)).toEqual([
      "id",
      "version",
      "model",
      "effort",
      "toolChannel",
      "invoke",
    ]);
  });

  it("spawns a real process and pipes the prompt over stdin", async () => {
    // Use node itself as a stand-in CLI: read stdin, echo it back prefixed.
    const status: AgentStatus = {
      id: "node-echo",
      name: "node",
      transport: "cli",
      binary: "node",
      available: true,
      path: process.execPath,
      version: "0.0.0",
      invokeArgs: [
        "-e",
        "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>process.stdout.write('got:'+d))",
      ],
    };
    const agent = createCliAgent(status);
    const r = await agent.invoke("hello stdin", { cwd: process.cwd() });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("got:hello stdin");
    // CLI telemetry reports only what is observable — transport, terminal
    // reason, and sizes. Rounds/tool internals stay absent, never fabricated.
    expect(r.invocation).toEqual({
      transport: "cli",
      terminalReason: "completed",
      requestChars: "hello stdin".length,
      responseChars: "got:hello stdin".length,
    });
  });

  it("prepends the advisory repository-access preamble — the CLI transport cannot hard-enforce", async () => {
    // The enforcement gap is deliberate and documented (RepositoryAccessPolicy):
    // a CLI owns its own filesystem tools, so `none`/`scoped` reach it only as
    // prompt text. This test pins that the preamble is all a CLI receives.
    const status: AgentStatus = {
      id: "node-echo",
      name: "node",
      transport: "cli",
      binary: "node",
      available: true,
      path: process.execPath,
      version: "0.0.0",
      invokeArgs: [
        "-e",
        "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>process.stdout.write('got:'+d))",
      ],
    };
    const agent = createCliAgent(status);
    const r = await agent.invoke("merge these", {
      cwd: process.cwd(),
      repositoryAccess: { mode: "none" },
    });
    expect(r.stdout).toMatch(/^got:Repository access policy: none\./);
    expect(r.stdout).toContain("Do not read repository files");
    expect(r.stdout).toMatch(/merge these$/);
  });
});

describe("createCliAgent structured output (ADR-0070)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /**
   * A stand-in CLI: reports on stderr the value it got for `--answer-schema`
   * (reading the file when it got a path) and answers like a CLI that
   * enforced a strict schema, with `null` for an optional field.
   */
  const STAND_IN = [
    "const fs=require('fs');",
    "const i=process.argv.indexOf('--answer-schema');",
    "const value=i<0?null:process.argv[i+1];",
    "const text=value===null?null:value.startsWith('{')?value:fs.readFileSync(value,'utf8');",
    "process.stderr.write(JSON.stringify({value,schema:text===null?null:JSON.parse(text)}));",
    "process.stdin.resume();",
    "process.stdin.on('end',()=>process.stdout.write('{\"pages\":[{\"title\":\"Login\",\"note\":null}]}\\n'));",
  ].join("");

  function standIn(structuredOutput?: AgentStructuredOutputConfig): AgentStatus {
    return {
      id: "node-schema",
      name: "node",
      transport: "cli",
      binary: "node",
      available: true,
      path: process.execPath,
      version: "0.0.0",
      // `--` ends node's own options, so the spliced flag reaches the script.
      invokeArgs: ["-e", STAND_IN, "--"],
      ...(structuredOutput ? { structuredOutput } : {}),
    };
  }

  const config = (carrier: "inline" | "file", dialect: "portable" | "openai-strict"): AgentStructuredOutputConfig => ({
    spliceAt: 3,
    flag: ["--answer-schema"],
    carrier,
    dialect,
    probe: { args: ["--help"], marker: "--answer-schema" },
  });

  const outputSchema = answerSchemaOf(
    z.object({ pages: z.array(z.object({ title: z.string().min(1), note: z.string().optional() })) }),
  )!;

  function received(stderr: string): { value: string | null; schema: Record<string, unknown> | null } {
    return JSON.parse(stderr);
  }

  it("passes an inline portable schema and leaves the answer as the CLI wrote it", async () => {
    const r = await createCliAgent(standIn(config("inline", "portable"))).invoke("propose", {
      cwd: process.cwd(),
      outputSchema,
    });
    expect(r.code).toBe(0);
    const { schema } = received(r.stderr);
    expect(schema).not.toHaveProperty("$schema");
    expect(schema).toMatchObject({ type: "object", required: ["pages"] });
    expect(r.stdout).toBe('{"pages":[{"title":"Login","note":null}]}\n');
    expect(r.invocation).toMatchObject({ structuredOutput: "native" });
  });

  it("writes a strict schema to a private file, decodes the answer, and removes the file", async () => {
    const r = await createCliAgent(standIn(config("file", "openai-strict"))).invoke("propose", {
      cwd: process.cwd(),
      outputSchema,
    });
    expect(r.code).toBe(0);
    const { value, schema } = received(r.stderr);
    const page = ((schema!.properties as Record<string, Record<string, unknown>>).pages.items as Record<string, unknown>);
    expect(page).toMatchObject({ required: ["title", "note"], additionalProperties: false });
    // The strict answer's `null` for the optional `note` means "absent".
    expect(JSON.parse(r.stdout)).toEqual({ pages: [{ title: "Login" }] });
    expect(existsSync(value!)).toBe(false);
    expect(r.invocation).toMatchObject({ structuredOutput: "native" });
  });

  it.each([
    ["a CLI without the flag", undefined, {}],
    ["the kill switch", config("inline", "portable"), { CODEWIKI_STRUCTURED_OUTPUT: "off" }],
  ])("keeps the prompt contract alone for %s", async (_label, structuredOutput, env) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const r = await createCliAgent(standIn(structuredOutput)).invoke("propose", {
      cwd: process.cwd(),
      outputSchema,
    });
    expect(received(r.stderr).value).toBeNull();
    expect(r.invocation).toMatchObject({ structuredOutput: "prompt" });
  });

  it("keeps the prompt contract for a schema the CLI's dialect cannot express", async () => {
    const record = answerSchemaOf(z.object({ byPath: z.record(z.string(), z.number()) }))!;
    const r = await createCliAgent(standIn(config("file", "openai-strict"))).invoke("propose", {
      cwd: process.cwd(),
      outputSchema: record,
    });
    expect(received(r.stderr).value).toBeNull();
    expect(r.invocation).toMatchObject({ structuredOutput: "prompt" });
  });
});
