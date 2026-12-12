import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ActionFailure } from "@/lib/http/action-result";
import type { RunClient } from "@/lib/runs/run-client";
import type { RunPhase } from "@/lib/runs/run-model";
import {
  MAX_RUN_POLL_FAILURES,
  RUN_POLL_MS,
  useProcessRun,
  type ProcessRunLoss,
} from "./use-process-run";

/**
 * COD-196 — the lifecycle contract every process-owned run surface shares:
 * Generation, Categorization, and Drift batch refresh. These tests are the
 * contract; the feature tests cover only how each maps a snapshot into its
 * own view.
 */

type Snapshot = { id: string; phase: RunPhase; note?: string };

const snap = (phase: RunPhase, id = "run-1"): Snapshot => ({ id, phase });

const ok = <T,>(data: T) => ({ ok: true as const, data });

const transportError = (message = "boom", status?: number): ActionFailure => ({
  ok: false,
  error: message,
  ...(status === undefined ? {} : { status }),
});

function fakeClient(): RunClient<Snapshot, { go: true }> & {
  read: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
} {
  return {
    read: vi.fn().mockResolvedValue(ok({ run: null })),
    start: vi.fn().mockResolvedValue(ok(snap("running"))),
    cancel: vi.fn().mockResolvedValue(ok({ run: snap("cancelled") })),
  } as never;
}

/** Let pending microtasks (a read's promise chain) settle. */
async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** Advance one poll interval and let the read's promise settle. */
async function tick(times = 1) {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      vi.advanceTimersByTime(RUN_POLL_MS);
      await Promise.resolve();
      await Promise.resolve();
    });
  }
}

describe("useProcessRun", () => {
  let client: ReturnType<typeof fakeClient>;
  let terminal: Snapshot[];
  let losses: ProcessRunLoss[];

  const mount = (options: Partial<Parameters<typeof useProcessRun>[0]> = {}) =>
    renderHook(() =>
      useProcessRun<Snapshot, { go: true }>({
        client,
        label: "test run",
        onTerminal: (s) => terminal.push(s),
        onLost: (loss) => losses.push(loss),
        ...(options as object),
      }),
    );

  beforeEach(() => {
    vi.useFakeTimers();
    client = fakeClient();
    terminal = [];
    losses = [];
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  describe("reattachment", () => {
    it("adopts an in-flight run found on mount", async () => {
      client.read.mockResolvedValue(ok({ run: snap("running") }));
      const { result } = mount();
      await flush();
    expect(result.current.snapshot?.phase).toBe("running");
      expect(result.current.running).toBe(true);
    });

    it("ignores a finished run by default — it belongs to whoever watched it", async () => {
      client.read.mockResolvedValue(ok({ run: snap("complete") }));
      const { result } = mount();
      await flush();
    expect(result.current.snapshot).toBeNull();
      expect(terminal).toEqual([]);
    });

    it("honors an attach predicate that refuses someone else's run", async () => {
      client.read.mockResolvedValue(ok({ run: snap("running", "other") }));
      const { result } = mount({ attach: (s: Snapshot) => s.id === "mine" });
      await flush();
    expect(result.current.snapshot).toBeNull();
    });

    // Drift adopts terminal runs so the per-page results stay on screen; the
    // terminal *effect* still must not re-fire on every page load.
    it("renders a terminal run it was told to adopt without re-firing onTerminal", async () => {
      client.read.mockResolvedValue(ok({ run: snap("complete") }));
      const { result } = mount({ attach: () => true });
      await flush();
    expect(result.current.snapshot?.phase).toBe("complete");
      expect(terminal).toEqual([]);
    });
  });

  // COD-327: a poll fires whether or not the last one answered, so two can be in the air.
  describe("overlapping reads", () => {
    it("applies answers in the order their reads were issued, so a late poll cannot rewind the run shown", async () => {
      let answerFirst: (value: unknown) => void = () => {};
      let answerSecond: (value: unknown) => void = () => {};
      client.read
        .mockResolvedValueOnce(ok({ run: snap("running", "run-a") }))
        .mockReturnValueOnce(new Promise((resolve) => (answerFirst = resolve)))
        .mockReturnValueOnce(new Promise((resolve) => (answerSecond = resolve)));
      const { result } = mount({ followLatest: true });
      await flush();
      await tick(2);
      expect(client.read).toHaveBeenCalledTimes(3);

      // The later poll answers first, and the earlier one before React commits
      // the newer run, so no effect cleanup stands between them.
      await act(async () => {
        answerSecond(ok({ run: snap("running", "run-b") }));
        answerFirst(ok({ run: snap("running", "run-a") }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(result.current.snapshot?.id).toBe("run-b");

      await act(async () => {
        await result.current.cancel();
      });
      expect(client.cancel).toHaveBeenCalledWith(expect.objectContaining({ id: "run-b" }));
    });

    it("lets an older completion of the same run land after a newer poll failed", async () => {
      let answerFirst: (value: unknown) => void = () => {};
      let answerSecond: (value: unknown) => void = () => {};
      client.read
        .mockResolvedValueOnce(ok({ run: snap("running") }))
        .mockReturnValueOnce(new Promise((resolve) => (answerFirst = resolve)))
        .mockReturnValueOnce(new Promise((resolve) => (answerSecond = resolve)));
      const { result } = mount();
      await flush();
      await tick(2);

      // A failure applies no snapshot, so it must not hide the completion still on its way.
      await act(async () => {
        answerSecond(transportError());
        answerFirst(ok({ run: snap("complete") }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(result.current.snapshot?.phase).toBe("complete");
      expect(terminal).toEqual([snap("complete")]);
      expect(losses).toEqual([]);
    });

    it("lets a start's snapshot land after a later reread found no run", async () => {
      let answerStart: (value: unknown) => void = () => {};
      client.start.mockReturnValueOnce(new Promise((resolve) => (answerStart = resolve)));
      const { result } = mount();
      await flush();

      let started: Promise<unknown> = Promise.resolve();
      await act(async () => {
        started = result.current.start({ go: true });
        // Issued after the start, answered before it: an empty read applies nothing.
        await result.current.reread();
      });
      await act(async () => {
        answerStart(ok(snap("running")));
        await started;
      });
      expect(result.current.snapshot).toEqual(snap("running"));
    });
  });

  describe("polling failure tolerance", () => {
    it("rides out one short of the documented limit and recovers on success", async () => {
      client.read.mockResolvedValue(ok({ run: snap("running") }));
      const { result } = mount();
      await flush();
    expect(result.current.running).toBe(true);

      client.read.mockResolvedValue(transportError());
      await tick(MAX_RUN_POLL_FAILURES - 1);
      expect(result.current.snapshot?.phase).toBe("running");
      expect(losses).toEqual([]);

      // A success resets the counter: the tolerance is for a blip, not a budget.
      client.read.mockResolvedValue(ok({ run: snap("running") }));
      await tick();
      client.read.mockResolvedValue(transportError());
      await tick(MAX_RUN_POLL_FAILURES - 1);
      expect(losses).toEqual([]);
    });

    it("reports the run lost at the documented number of consecutive failures", async () => {
      client.read.mockResolvedValue(ok({ run: snap("running") }));
      const { result } = mount();
      await flush();
    expect(result.current.running).toBe(true);

      client.read.mockResolvedValue(transportError("server gone"));
      await tick(MAX_RUN_POLL_FAILURES);

      expect(result.current.snapshot).toBeNull();
      expect(result.current.error).toBe("server gone");
      expect(losses).toEqual([{ message: "server gone", reason: "transport" }]);
    });
  });

  it("treats a missing retained snapshot as a loss, not a result", async () => {
    client.read.mockResolvedValue(ok({ run: snap("running") }));
    const { result } = mount();
    await flush();
    expect(result.current.running).toBe(true);

    client.read.mockResolvedValue(ok({ run: null }));
    await tick();

    expect(result.current.snapshot).toBeNull();
    expect(losses).toEqual([
      { message: "The test run is no longer available.", reason: "evicted" },
    ]);
    expect(terminal).toEqual([]);
  });

  describe("start", () => {
    it("adopts the started snapshot and clears a prior error", async () => {
      const { result } = mount();
      await flush();
      let started: unknown;
      await act(async () => {
        started = await result.current.start({ go: true });
      });
      expect(started).toEqual(ok(snap("running")));
      expect(result.current.snapshot?.phase).toBe("running");
      expect(result.current.error).toBeNull();
    });

    it("surfaces a refused start as a transport error and stays idle", async () => {
      client.start.mockResolvedValue(transportError("already running"));
      const { result } = mount();
      await act(async () => {
        await result.current.start({ go: true });
      });
      expect(result.current.snapshot).toBeNull();
      expect(result.current.error).toBe("already running");
      expect(result.current.running).toBe(false);
    });


    it("keeps a refusal visible when an evaluation conflict leaves the original proposal intact", async () => {
      const proposal = snap("complete", "scan");
      client.start.mockResolvedValue(transportError("Workspace changed", 409));
      client.read.mockResolvedValue(ok({ run: proposal }));
      const { result } = mount({ attach: () => true });
      await flush();
      await act(async () => {
        expect((await result.current.start({ go: true }, proposal.id)).ok).toBe(false);
      });
      expect(result.current.error).toBe("Workspace changed");
      expect(result.current.snapshot).toEqual(proposal);
    });

    it("reattaches to an in-flight run when the server rejects a duplicate start", async () => {
      client.start.mockResolvedValue(transportError("already running", 409));
      client.read
        .mockResolvedValueOnce(ok({ run: null }))
        .mockResolvedValueOnce(ok({ run: snap("running", "server-run") }));
      const { result } = mount();
      await flush();

      let started: unknown;
      await act(async () => {
        started = await result.current.start({ go: true });
      });

      expect(started).toEqual(ok(snap("running", "server-run")));
      expect(result.current.snapshot).toEqual(snap("running", "server-run"));
      expect(result.current.error).toBeNull();
      expect(result.current.running).toBe(true);
      expect(client.read).toHaveBeenCalledTimes(2);
      expect(losses).toEqual([]);
    });

    it("does not evict the current run for a generic start validation failure", async () => {
      client.start.mockResolvedValue(transportError("invalid request", 400));
      client.read.mockResolvedValueOnce(ok({ run: snap("running", "existing-run") }));
      const { result } = mount();
      await flush();

      await act(async () => {
        await result.current.start({ go: true });
      });

      expect(result.current.snapshot).toEqual(snap("running", "existing-run"));
      expect(result.current.error).toBe("invalid request");
      expect(result.current.running).toBe(true);
      // Only the mount reattachment read ran; a validation refusal is not
      // evidence that a retained run was evicted.
      expect(client.read).toHaveBeenCalledTimes(1);
      expect(losses).toEqual([]);
    });
  });

  it("adopts the cancelled snapshot the DELETE returns", async () => {
    client.read.mockResolvedValue(ok({ run: snap("running") }));
    const { result } = mount();
    await flush();
    expect(result.current.running).toBe(true);

    await act(async () => {
      await result.current.cancel();
    });
    expect(result.current.snapshot?.phase).toBe("cancelled");
    expect(terminal.map((s) => s.phase)).toEqual(["cancelled"]);
  });

  it("detaches instead of accepting a successor from a late cancel", async () => {
    client.read.mockResolvedValue(ok({ run: snap("running", "shown") }));
    const { result } = mount();
    await flush();
    await tick();
    expect(client.read).toHaveBeenLastCalledWith("shown");
    client.cancel.mockResolvedValue(ok({ run: snap("complete", "other") }));
    await act(async () => { await result.current.cancel(); });
    expect(result.current.snapshot).toBeNull();
    expect(losses.at(-1)?.reason).toBe("evicted");
    expect(terminal).toEqual([]);
  });

  it("names the run it shows when it cancels", async () => {
    client.read.mockResolvedValue(ok({ run: snap("running", "shown") }));
    const { result } = mount();
    await flush();

    await act(async () => {
      await result.current.cancel();
    });
    expect(client.cancel).toHaveBeenCalledWith(snap("running", "shown"));
  });

  it("pins an explicit reread to the attached run even if the server returns a replacement", async () => {
    client.read.mockResolvedValueOnce(ok({ run: snap("running", "own") }));
    const { result } = mount();
    await flush();
    client.read.mockResolvedValueOnce(ok({ run: snap("running", "other") }));
    await act(async () => {
      expect(await result.current.reread()).toEqual(ok({ run: null }));
    });
    expect(client.read).toHaveBeenLastCalledWith("own");
    expect(result.current.snapshot).toEqual(snap("running", "own"));
  });

  it("rereads after a detach and adopts what the surface would adopt on mount", async () => {
    client.read.mockResolvedValue(ok({ run: snap("running") }));
    const { result } = mount();
    await flush();
    act(() => result.current.detach());

    await act(async () => {
      await result.current.reread();
    });
    expect(result.current.snapshot).toEqual(snap("running"));

    act(() => result.current.detach());
    client.read.mockResolvedValue(ok({ run: snap("complete") }));
    await act(async () => {
      await result.current.reread();
    });
    // Terminal history is not adopted by default, as on mount.
    expect(result.current.snapshot).toBeNull();
  });

  it("returns a failed reread to the surface, adopting nothing and losing nothing", async () => {
    const { result } = mount();
    await flush();
    client.read.mockResolvedValue(transportError("offline"));

    let read: Awaited<ReturnType<typeof result.current.reread>> | undefined;
    await act(async () => {
      read = await result.current.reread();
    });
    expect(read).toEqual(transportError("offline"));
    expect(result.current.snapshot).toBeNull();
    expect(result.current.error).toBeNull();
    expect(losses).toEqual([]);
  });

  describe("terminal observation", () => {
    for (const phase of ["complete", "cancelled", "error"] as const) {
      it(`fires exactly once when a run ends in "${phase}"`, async () => {
        client.read.mockResolvedValue(ok({ run: snap("running") }));
        const { result } = mount();
        await flush();
    expect(result.current.running).toBe(true);

        client.read.mockResolvedValue(ok({ run: snap(phase) }));
        // Several polls land on the same finished run; the effect is not news
        // twice.
        await tick(3);

        expect(terminal.map((s) => s.phase)).toEqual([phase]);
        expect(result.current.running).toBe(false);
      });
    }

    it("fires again for a different run identity", async () => {
      client.read.mockResolvedValue(ok({ run: snap("running") }));
      const { result } = mount();
      await flush();
    expect(result.current.running).toBe(true);
      client.read.mockResolvedValue(ok({ run: snap("complete") }));
      await tick();

      client.start.mockResolvedValue(ok(snap("running", "run-2")));
      await act(async () => {
        await result.current.start({ go: true });
      });
      client.read.mockResolvedValue(ok({ run: snap("complete", "run-2") }));
      await tick(2);

      expect(terminal.map((s) => s.id)).toEqual(["run-1", "run-2"]);
    });
  });

  it("stops polling when the component unmounts, without cancelling the run", async () => {
    client.read.mockResolvedValue(ok({ run: snap("running") }));
    const { result, unmount } = mount();
    await flush();
    expect(result.current.running).toBe(true);
    const readsWhileMounted = client.read.mock.calls.length;

    unmount();
    await tick(3);

    expect(client.read.mock.calls.length).toBe(readsWhileMounted);
    expect(client.cancel).not.toHaveBeenCalled();
  });

  it("detaches without stopping the run", async () => {
    client.read.mockResolvedValue(ok({ run: snap("running") }));
    const { result } = mount();
    await flush();
    expect(result.current.running).toBe(true);

    act(() => result.current.detach());
    expect(result.current.snapshot).toBeNull();
    expect(client.cancel).not.toHaveBeenCalled();
  });
});
