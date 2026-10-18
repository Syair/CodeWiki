import { beforeEach, describe, expect, it, vi } from "vitest";

const lock = vi.hoisted(() => ({ withExpandLock: vi.fn() }));
const routing = vi.hoisted(() => ({
  writeRoutingMap: vi.fn(),
  reportRoutingMapRebuildFailure: vi.fn(),
}));

vi.mock("@/lib/wiki/runtime/expand-lock", () => ({ withExpandLock: lock.withExpandLock }));
vi.mock("@/lib/wiki/page/routing-map", () => ({
  writeRoutingMap: routing.writeRoutingMap,
  reportRoutingMapRebuildFailure: routing.reportRoutingMapRebuildFailure,
}));

const { commitWikiBatch } = await import("./batch-commit");

beforeEach(() => {
  vi.clearAllMocks();
  lock.withExpandLock.mockImplementation(
    async (_wikiDir: string, run: () => Promise<unknown>) => ({
      ok: true,
      value: await run(),
    }),
  );
  routing.writeRoutingMap.mockResolvedValue(undefined);
});

describe("commitWikiBatch", () => {
  it("publishes every successful mutation under one lock and rebuilds once", async () => {
    const changed: string[] = [];
    const result = await commitWikiBatch(
      "/repo/.codewiki",
      ["a", "b", "c", "d"].map((id) => async () => {
        changed.push(id);
        return { changed: true, value: id };
      }),
    );

    expect(result).toMatchObject({ ok: true });
    expect(changed).toEqual(["a", "b", "c", "d"]);
    expect(lock.withExpandLock).toHaveBeenCalledTimes(1);
    expect(routing.writeRoutingMap).toHaveBeenCalledTimes(1);
    expect(routing.writeRoutingMap).toHaveBeenCalledWith("/repo/.codewiki");
  });

  it("isolates one failed mutation and indexes its successful siblings", async () => {
    const result = await commitWikiBatch("/repo/.codewiki", [
      async () => ({ changed: true, value: "a" }),
      async () => {
        throw new Error("disk full");
      },
      async () => ({ changed: true, value: "c" }),
    ]);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.results.map((entry) => entry.ok)).toEqual([true, false, true]);
    expect(routing.writeRoutingMap).toHaveBeenCalledTimes(1);
  });

  it("returns busy without running or indexing mutations", async () => {
    lock.withExpandLock.mockResolvedValue({ ok: false, reason: "busy" });
    const mutate = vi.fn(async () => ({ changed: true, value: "a" }));

    await expect(
      commitWikiBatch("/repo/.codewiki", [mutate]),
    ).resolves.toEqual({ ok: false, reason: "busy" });
    expect(mutate).not.toHaveBeenCalled();
    expect(routing.writeRoutingMap).not.toHaveBeenCalled();
  });

  it("surfaces a failed best-effort map rebuild without failing page mutations", async () => {
    routing.writeRoutingMap.mockRejectedValueOnce(new Error("locked index"));
    const result = await commitWikiBatch("/repo/.codewiki", [
      async () => ({ changed: true, value: "saved" }),
    ]);

    expect(result).toMatchObject({ ok: true });
    expect(routing.reportRoutingMapRebuildFailure).toHaveBeenCalledWith(
      "batch commit",
      expect.any(Error),
    );
  });

  it("reports a reconciliation hook failure instead of marking the batch done", async () => {
    const afterMutations = vi.fn(async () => {
      throw new Error("CrossLink reconciliation failed");
    });

    await expect(
      commitWikiBatch(
        "/repo/.codewiki",
        [async () => ({ changed: true, value: "a" })],
        { afterMutations },
      ),
    ).resolves.toMatchObject({ ok: false, reason: "hook-error" });
    expect(afterMutations).toHaveBeenCalledTimes(1);
    expect(routing.writeRoutingMap).not.toHaveBeenCalled();
  });
});
