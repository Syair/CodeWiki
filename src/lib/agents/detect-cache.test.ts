/**
 * The memo around {@link detect} (COD-perf). Detection spawns every CLI
 * agent's `--version` probe, so it must run once per process, must not be
 * entered twice by callers that arrive together, and must not pin a failure.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const detect = vi.hoisted(() => vi.fn());
vi.mock("./detect", () => ({ detect }));

const { detectAgents, rescan, invalidateAgentCache } = await import("./detect-cache");

const status = (id: string) => ({
  id,
  name: id,
  transport: "cli" as const,
  binary: id,
  available: true,
  path: `/usr/bin/${id}`,
  version: "1.0.0",
  invokeArgs: [],
});

afterEach(() => {
  invalidateAgentCache();
  detect.mockReset();
});

describe("agent detection memo", () => {
  it("probes once for callers that arrive while detection is in flight", async () => {
    let release!: (value: unknown) => void;
    detect.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );

    const first = detectAgents();
    const second = detectAgents();
    release([status("claude")]);

    expect(await first).toEqual(await second);
    // The whole point: a second caller joins the running probe round rather
    // than spawning every CLI again.
    expect(detect).toHaveBeenCalledTimes(1);
  });

  it("serves the memo on later calls", async () => {
    detect.mockResolvedValue([status("claude")]);
    await detectAgents();
    await detectAgents();
    expect(detect).toHaveBeenCalledTimes(1);
  });

  it("re-probes on rescan", async () => {
    detect.mockResolvedValue([status("claude")]);
    await detectAgents();
    await rescan();
    expect(detect).toHaveBeenCalledTimes(2);
  });

  it("never pins a failed detection", async () => {
    detect.mockRejectedValueOnce(new Error("PATH exploded"));
    await expect(detectAgents()).rejects.toThrow("PATH exploded");

    // A transient failure must not become the permanent answer.
    detect.mockResolvedValue([status("claude")]);
    expect(await detectAgents()).toEqual([status("claude")]);
    expect(detect).toHaveBeenCalledTimes(2);
  });
});
