import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  killTrackedAgentChildren,
  liveAgentChildCount,
  trackAgentChild,
} from "./invoke";

/**
 * A spawned agent CLI outlives the request that started it, and on Windows it
 * is not in the server's process group — so nothing kills it when the server
 * goes down. These cover the tracking contract the exit hook depends on; the
 * hook body itself is `killTrackedAgentChildren`, exercised directly rather
 * than by emitting signals inside the test runner.
 */
class FakeChild extends EventEmitter {
  signals: Array<NodeJS.Signals | number | undefined> = [];
  kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(signal);
    return true;
  }
}

const fake = () => new FakeChild() as unknown as ChildProcess & FakeChild;

afterEach(() => {
  killTrackedAgentChildren();
});

describe("agent child tracking", () => {
  it("SIGTERMs every live child at teardown", () => {
    const first = fake();
    const second = fake();
    trackAgentChild(first);
    trackAgentChild(second);
    expect(liveAgentChildCount()).toBe(2);

    killTrackedAgentChildren();

    expect(first.signals).toEqual(["SIGTERM"]);
    expect(second.signals).toEqual(["SIGTERM"]);
    // Forgotten as it is killed, so a second teardown pass is a no-op.
    expect(liveAgentChildCount()).toBe(0);
    killTrackedAgentChildren();
    expect(first.signals).toEqual(["SIGTERM"]);
  });

  it("forgets a child that exited on its own", () => {
    const child = fake();
    trackAgentChild(child);
    child.emit("close", 0);
    expect(liveAgentChildCount()).toBe(0);

    killTrackedAgentChildren();
    expect(child.signals).toEqual([]);
  });

  it("forgets a child that failed to spawn", () => {
    const child = fake();
    trackAgentChild(child);
    child.emit("error", new Error("ENOENT"));
    expect(liveAgentChildCount()).toBe(0);
  });

  it("registers the process hook once, however many children are tracked", () => {
    // A dev hot reload re-evaluates this module while the previous instance's
    // children are still running; double registration would leak a listener
    // per reload and trip Node's max-listeners warning.
    trackAgentChild(fake());
    const exitListeners = process.listenerCount("exit");
    const termListeners = process.listenerCount("SIGTERM");

    for (let index = 0; index < 5; index += 1) trackAgentChild(fake());

    expect(process.listenerCount("exit")).toBe(exitListeners);
    expect(process.listenerCount("SIGTERM")).toBe(termListeners);
  });

  it("survives a child whose kill throws", () => {
    const child = fake();
    child.kill = () => {
      throw new Error("ESRCH");
    };
    trackAgentChild(child);
    const survivor = fake();
    trackAgentChild(survivor);

    expect(() => killTrackedAgentChildren()).not.toThrow();
    expect(survivor.signals).toEqual(["SIGTERM"]);
  });
});
