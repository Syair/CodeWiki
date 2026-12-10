import { PassThrough, Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { MAX_IMPACT_DIFF_BYTES } from "@/lib/wiki/operations/workspace-impact-ops";
import { EXIT, type CliIo } from "./io";
import { workspaceImpactCommand } from "./workspace-impact";

function capture(options: Partial<CliIo> = {}) {
  const out = vi.fn<(text: string) => void>();
  const err = vi.fn<(text: string) => void>();
  const io: CliIo = { cwd: process.cwd(), env: {}, interactive: false, stdout: out, stderr: err, ...options };
  return { io, out, err, json: () => JSON.parse(out.mock.calls.map(([text]) => text).join("")) };
}

const scope = ["summary", "--workspace", ".", "--member", "00000000000000000000000001"];

describe("codewiki workspace-impact", () => {
  it("returns one JSON error and a diagnostic for malformed options or missing configuration", async () => {
    const bad = capture();
    expect(await workspaceImpactCommand([...scope, "--private-value"], bad.io)).toBe(EXIT.usage);
    expect(bad.json()).toMatchObject({ version: 1, error: { code: "bad-request" } });
    expect(bad.out).toHaveBeenCalledOnce();
    expect(bad.err).toHaveBeenCalledOnce();
    expect(bad.out.mock.calls[0]![0]).not.toContain("private-value");

    const unconfigured = capture();
    expect(await workspaceImpactCommand(["summary", "--member", "id", "commits", "HEAD~1", "HEAD"], unconfigured.io)).toBe(EXIT.config);
    expect(unconfigured.json()).toMatchObject({ version: 1, error: { code: "configuration" } });
  });

  it("bounds diff stdin before parsing and cancels a stalled stdin read", async () => {
    const diff = [...scope, "diff", "HEAD", "worktree", "-"];
    const over = capture({ stdin: Readable.from([Buffer.alloc(MAX_IMPACT_DIFF_BYTES + 1)]) });
    expect(await workspaceImpactCommand(diff, over.io)).toBe(EXIT.usage);
    expect(over.json()).toMatchObject({ error: { message: expect.stringContaining("byte limit") } });

    const controller = new AbortController();
    const dispose = vi.fn();
    const stalled = capture({
      stdin: new PassThrough(), startCancellation: () => ({ signal: controller.signal, dispose }),
    });
    const running = workspaceImpactCommand(diff, stalled.io);
    controller.abort();
    expect(await running).toBe(EXIT.refused);
    expect(stalled.json()).toMatchObject({ version: 1, error: { code: "interrupted" } });
    expect(dispose).toHaveBeenCalledOnce();
  });
});
