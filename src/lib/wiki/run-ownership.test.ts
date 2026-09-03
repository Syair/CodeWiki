import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRunOwnership, type RunOwnership } from "./run-ownership";

/**
 * COD-201 — the ownership contract `run-store` and Planning now share. The
 * mechanics are only observable from inside a store, so they are tested here
 * once rather than white-box in each consumer's behavior tests.
 */

type Entry = { phase: "working" | "review" | "done"; payload: string[] };

let seq = 0;
let now: number;
let disposed: Entry[];

function ownership(
  over: Partial<Parameters<typeof createRunOwnership<Entry>>[0]> = {},
): RunOwnership<Entry> {
  // A fresh registry key per test: the store is process-global by design.
  const owner = createRunOwnership<Entry>({
    kind: `test-${(seq += 1)}`,
    // The consumer's phase vocabulary, and the only phase fact ownership takes.
    isTerminal: (entry) => entry.phase === "done",
    dispose: (entry) => {
      disposed.push(entry);
      entry.payload.length = 0;
    },
    ...over,
  });
  owner.configureRetention({ now: () => now, graceMs: 100, ttlMs: 500 });
  return owner;
}

const entry = (phase: Entry["phase"] = "working"): Entry => ({
  phase,
  payload: ["heavy"],
});

beforeEach(() => {
  now = 0;
  disposed = [];
});
afterEach(() => {
  vi.useRealTimers();
});

describe("run identity", () => {
  it("mints a higher identity for every installed run", () => {
    const owner = ownership();
    const first = owner.install("/p", entry());
    const second = owner.install("/p", entry());
    expect(second.runId).toBeGreaterThan(first.runId);
  });

  it("gates writes on identity: a superseded run is no longer current", () => {
    const owner = ownership();
    const first = owner.install("/p", entry());
    expect(owner.isCurrent("/p", first.runId)).toBe(true);
    const second = owner.install("/p", entry());
    expect(owner.isCurrent("/p", first.runId)).toBe(false);
    expect(owner.isCurrent("/p", second.runId)).toBe(true);
  });

  it("keeps identities per project", () => {
    const owner = ownership();
    const a = owner.install("/a", entry());
    owner.install("/b", entry());
    expect(owner.isCurrent("/a", a.runId)).toBe(true);
  });
});

describe("cancellation tokens", () => {
  it("aborts the token it replaces on install", () => {
    const owner = ownership();
    const first = owner.install("/p", entry());
    owner.install("/p", entry());
    expect(first.controller.signal.aborted).toBe(true);
  });

  it("renew keeps the entry but replaces identity and token", () => {
    const owner = ownership();
    const first = owner.install("/p", entry());
    // The owned run is mutated in place, so capture what renew must replace.
    const outgoing = first.controller;
    const outgoingRunId = first.runId;
    const held = first.entry;
    const renewed = owner.renew("/p")!;

    expect(outgoing.signal.aborted).toBe(true);
    expect(renewed.controller).not.toBe(outgoing);
    expect(renewed.controller.signal.aborted).toBe(false);
    expect(renewed.runId).toBeGreaterThan(outgoingRunId);
    expect(renewed.entry).toBe(held);
  });

  it("retoken replaces a spent token without touching identity", () => {
    const owner = ownership();
    const run = owner.install("/p", entry("done"));
    const spent = run.controller;
    spent.abort();

    const retokened = owner.retoken("/p")!;

    expect(retokened.controller).not.toBe(spent);
    expect(retokened.controller.signal.aborted).toBe(false);
    // The identity is what every in-flight writer gates on: a re-token is the
    // same run picking up a usable token, so nothing is superseded.
    expect(retokened.runId).toBe(run.runId);
    expect(owner.isCurrent("/p", run.runId)).toBe(true);
  });

  it("retoken leaves a live token alone — nothing working under it is stopped", () => {
    const owner = ownership();
    const run = owner.install("/p", entry());
    const live = run.controller;

    const retokened = owner.retoken("/p")!;

    expect(retokened.controller).toBe(live);
    expect(live.signal.aborted).toBe(false);
    expect(retokened.runId).toBe(run.runId);
  });

  it("retoken restarts the terminal retention clock so a resumed run is not evicted", () => {
    const owner = ownership();
    const run = owner.install("/p", entry("done"));
    owner.get("/p");
    now = 400;

    owner.retoken("/p");
    owner.get("/p");
    now = 800;
    owner.prune();

    // Terminal at 400, not 0: the ttl window restarted with the resumed work.
    expect(owner.peek("/p")).toBe(run);
  });

  it("aborts and disposes on removal", () => {
    const owner = ownership();
    const run = owner.install("/p", entry());
    owner.remove("/p");
    expect(run.controller.signal.aborted).toBe(true);
    expect(disposed).toEqual([run.entry]);
    expect(owner.peek("/p")).toBeUndefined();
  });
});

describe("heartbeat", () => {
  it("ticks while the run owns the project and stops when superseded", () => {
    vi.useFakeTimers();
    const owner = ownership();
    owner.install("/p", entry());
    const tick = vi.fn();
    owner.startHeartbeat("/p", 1_000, tick);

    vi.advanceTimersByTime(3_000);
    expect(tick).toHaveBeenCalledTimes(3);

    // A replacement run must not be kept alive by the old runner's timer.
    owner.install("/p", entry());
    vi.advanceTimersByTime(3_000);
    expect(tick).toHaveBeenCalledTimes(3);
  });

  it("hands back an identity-gated stop that cannot cancel a replacement", () => {
    vi.useFakeTimers();
    const owner = ownership();
    owner.install("/p", entry());
    const stale = vi.fn();
    const stopStale = owner.startHeartbeat("/p", 1_000, stale);

    owner.install("/p", entry());
    const live = vi.fn();
    owner.startHeartbeat("/p", 1_000, live);

    stopStale();
    vi.advanceTimersByTime(2_000);
    expect(live).toHaveBeenCalledTimes(2);
    expect(stale).not.toHaveBeenCalled();
  });

  it("stops the timer when the run is evicted", () => {
    vi.useFakeTimers();
    const owner = ownership();
    owner.install("/p", entry("done"));
    const tick = vi.fn();
    owner.startHeartbeat("/p", 1_000, tick);

    now = 1_000;
    owner.prune();
    vi.advanceTimersByTime(3_000);
    expect(tick).not.toHaveBeenCalled();
  });
});

describe("terminal retention", () => {
  it("keeps a terminal run pollable through the grace window, then evicts it", () => {
    const owner = ownership();
    const run = owner.install("/p", entry());
    run.entry.phase = "done";
    owner.refreshTerminal("/p");

    now = 99;
    expect(owner.get("/p")).toBeDefined();
    now = 500;
    expect(owner.get("/p")).toBeUndefined();
    expect(disposed).toHaveLength(1);
  });

  // The reason Planning could not simply reuse `run-store`: a run resting in a
  // human-wait phase must never age out from under the person in it.
  it("never evicts a run its consumer does not call terminal", () => {
    const owner = ownership();
    const run = owner.install("/p", entry());
    run.entry.phase = "review";
    owner.refreshTerminal("/p");

    now = 10_000;
    expect(owner.get("/p")?.entry.phase).toBe("review");
    expect(disposed).toEqual([]);
  });

  it("bounds terminal runs by LRU once each has had its grace window", () => {
    const owner = ownership();
    owner.configureRetention({
      now: () => now,
      graceMs: 100,
      ttlMs: 10_000,
      maxTerminalRuns: 2,
    });
    for (const path of ["/a", "/b", "/c", "/d"]) {
      const run = owner.install(path, entry());
      run.entry.phase = "done";
      owner.refreshTerminal(path);
    }
    // Touch the two oldest so recency, not age, decides who survives.
    owner.get("/a");
    owner.get("/b");

    now = 100;
    owner.prune();
    expect([...owner.all().keys()].sort()).toEqual(["/a", "/b"]);
  });

  it("holds a burst above the cap until each has been pollable", () => {
    const owner = ownership();
    owner.configureRetention({
      now: () => now,
      graceMs: 100,
      ttlMs: 10_000,
      maxTerminalRuns: 1,
    });
    for (const path of ["/a", "/b", "/c"]) {
      const run = owner.install(path, entry());
      run.entry.phase = "done";
      owner.refreshTerminal(path);
    }
    now = 50; // inside the grace window
    owner.prune();
    expect(owner.all().size).toBe(3);
  });

  it("dates a hot-reloaded entry with no metadata from the consumer's clock", () => {
    const owner = ownership({
      terminalAt: () => 0,
    });
    const run = owner.install("/p", entry("done"));
    delete run.terminalAt;
    delete run.lastAccessOrder;

    now = 600;
    expect(owner.get("/p")).toBeUndefined();
  });
});

describe("clear", () => {
  it("aborts, disposes, and forgets one project or all of them", () => {
    const owner = ownership();
    const a = owner.install("/a", entry());
    const b = owner.install("/b", entry());

    owner.clear("/a");
    expect(a.controller.signal.aborted).toBe(true);
    expect(owner.peek("/a")).toBeUndefined();
    expect(owner.peek("/b")).toBeDefined();

    owner.clear();
    expect(b.controller.signal.aborted).toBe(true);
    expect(owner.all().size).toBe(0);
  });
});
