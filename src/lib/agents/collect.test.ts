import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { AgentOutputLimitError, collectAgentOutput } from "./collect";

/** Spawn a node one-liner as a stand-in for an agent CLI. */
function fakeAgent(script: string) {
  return spawn(process.execPath, ["-e", script], {
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe("collectAgentOutput", () => {
  it("collects stdout, stderr, and the exit code", async () => {
    const child = fakeAgent(
      `process.stdout.write("out"); process.stderr.write("err"); process.exit(3);`,
    );
    const result = await collectAgentOutput(child);
    expect(result.stdout).toBe("out");
    expect(result.stderr).toBe("err");
    expect(result.code).toBe(3);
  });

  it("streams stdout chunks to onChunk", async () => {
    const child = fakeAgent(`process.stdout.write("hello world");`);
    const chunks: string[] = [];
    const result = await collectAgentOutput(child, {
      onChunk: (c) => chunks.push(c),
    });
    expect(chunks.join("")).toBe("hello world");
    expect(result.code).toBe(0);
  });

  it("rejects with AgentOutputLimitError when stdout exceeds the cap", async () => {
    // Bounded loop so the test can't hang even if the cap fails: ~1MB total
    // against a 10KB cap.
    const child = fakeAgent(
      `const b = "x".repeat(1024); for (let i = 0; i < 1024; i++) process.stdout.write(b);`,
    );
    await expect(
      collectAgentOutput(child, { maxStdoutChars: 10 * 1024 }),
    ).rejects.toBeInstanceOf(AgentOutputLimitError);
  });

  it("truncates stderr at the cap instead of failing the run", async () => {
    const child = fakeAgent(
      `const b = "e".repeat(1024); for (let i = 0; i < 64; i++) process.stderr.write(b); process.stdout.write("ok");`,
    );
    const result = await collectAgentOutput(child, { maxStderrChars: 2048 });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("ok");
    expect(result.stderr).toContain("[stderr truncated]");
    // Cap plus the truncation marker, nothing more.
    expect(result.stderr.length).toBeLessThan(2048 + 1024 + 64);
  });

  it("kills the child when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const child = fakeAgent(`setTimeout(() => {}, 60_000);`);
    const result = await collectAgentOutput(child, {
      signal: controller.signal,
    });
    // Killed, not a clean exit — exact code/null is platform-dependent.
    expect(result.code).not.toBe(0);
  });

  it("kills the child when the signal aborts mid-run", async () => {
    const controller = new AbortController();
    const child = fakeAgent(
      `process.stdout.write("started"); setTimeout(() => {}, 60_000);`,
    );
    const promise = collectAgentOutput(child, {
      signal: controller.signal,
      onChunk: () => controller.abort(),
    });
    const result = await promise;
    expect(result.stdout).toContain("started");
    expect(result.code).not.toBe(0);
  });
});
