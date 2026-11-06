import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEffect, useState } from "react";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import { useGeneration } from "./use-generation";

/**
 * The generation Adapter's contract with its consumers.
 *
 * Referential stability is part of that contract, not an implementation
 * detail: a consumer that gates an effect on `cancel` would, with a fresh
 * closure per render, send a DELETE per render. The hook is polled and
 * re-rendered constantly while a run works, so an unstable action is a request
 * loop, and a silent one: every DELETE answers 200. (`regenerate-modal` once
 * cancelled from such an effect whenever it sat closed; it no longer cancels
 * on close at all — see regenerate-modal-run.test.tsx.)
 */

const reads = { count: 0 };
let deletes: number;
let startOverride: (() => Promise<unknown>) | null = null;

vi.mock("@/lib/wiki/generation/gen-run-client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/wiki/generation/gen-run-client")>(
    "@/lib/wiki/generation/gen-run-client",
  );
  return {
    ...actual,
    genRunClient: {
      read: async () => {
        reads.count += 1;
        return { ok: true, data: { run: null } };
      },
      start: async () =>
        startOverride ? startOverride() : { ok: false, error: "no agent" },
      cancel: async () => {
        deletes += 1;
        return { ok: true, data: { run: null } };
      },
    },
  };
});
beforeEach(() => {
  reads.count = 0;
  deletes = 0;
  startOverride = null;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

describe("useGeneration action identity", () => {
  it("reports running while a start request is still pending", async () => {
    let resolveStart!: (value: unknown) => void;
    startOverride = () =>
      new Promise((resolve) => {
        resolveStart = resolve;
      });

    const { result } = renderHook(() => useGeneration());
    await flush();

    let pending: Promise<unknown> | undefined;
    act(() => {
      pending = result.current.run({
        agent: { agentId: "codex", model: "", effort: "" },
      });
    });
    expect(result.current.running).toBe(true);

    await act(async () => {
      resolveStart({ ok: false, error: "no agent" });
      await pending;
    });
    expect(result.current.running).toBe(false);
  });

  it("keeps every action stable across re-renders", async () => {
    const { result, rerender } = renderHook(() => useGeneration());
    await flush();
    const first = { ...result.current };

    rerender();
    rerender();
    await flush();

    // A consumer's dependency array must not see these move.
    expect(result.current.cancel).toBe(first.cancel);
    expect(result.current.reset).toBe(first.reset);
    expect(result.current.run).toBe(first.run);
  });

  it("does not cancel a run a consumer never asked it to", () => {
    // The regression's actual shape: the effect lives in the consumer, so the
    // hook alone cannot show it. A consumer's close handler, reduced to the two
    // lines that matter.
    let rerender: () => void = () => {};
    function Modal({ open }: { open: boolean }) {
      const { cancel } = useGeneration();
      const [, tick] = useState(0);
      rerender = () => tick((n) => n + 1);
      useEffect(() => {
        if (!open) cancel();
      }, [open, cancel]);
      return null;
    }

    render(<Modal open={false} />);
    const afterMount = deletes;
    for (let i = 0; i < 5; i += 1) act(() => rerender());

    // Closing once means cancelling once, however often the modal re-renders.
    expect(deletes).toBe(afterMount);
    expect(afterMount).toBe(1);
  });
});
