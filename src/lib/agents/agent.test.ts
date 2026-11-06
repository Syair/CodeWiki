import { describe, expect, it } from "vitest";
import {
  createCliAgent,
  repositoryAccessPreamble,
} from "./agent";
import type { AgentStatus } from "./detect";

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
    // Unbound model defaults to null.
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
    const r = await agent.invoke("hello stdin");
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
      repositoryAccess: { mode: "none" },
    });
    expect(r.stdout).toMatch(/^got:Repository access policy: none\./);
    expect(r.stdout).toContain("Do not read repository files");
    expect(r.stdout).toMatch(/merge these$/);
  });
});

describe("repositoryAccessPreamble", () => {
  it("returns null for full or omitted policies so prompts stay byte-identical", () => {
    expect(repositoryAccessPreamble(undefined)).toBeNull();
    expect(repositoryAccessPreamble({ mode: "full" })).toBeNull();
  });

  it("instructs a self-contained run under none", () => {
    const p = repositoryAccessPreamble({ mode: "none" });
    expect(p).toContain("Repository access policy: none.");
    expect(p).toContain("answer only from the prompt content");
  });

  it("lists the allowlist under scoped", () => {
    const p = repositoryAccessPreamble({
      mode: "scoped",
      paths: ["src/a.ts", "src/auth"],
    });
    expect(p).toContain("Repository access policy: scoped.");
    expect(p).toContain("- src/a.ts");
    expect(p).toContain("- src/auth");
    expect(p).toContain("Do not read repository files outside this list.");
  });
});
