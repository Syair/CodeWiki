import { GEN_RUN_STDOUT_BYTES } from "./gen-progress";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@/lib/agents/agent";
import type { CheckoutRemedyRefusal } from "@/lib/wiki/placement/checkout-refusal";
import type { GenEvent } from "./gen-events";
import type { GenerateOptions } from "./generate-page";
import {
  cancelGenRun,
  clearGenRuns,
  getGenRun,
  startGenRun,
  type StartGenRunInput,
} from "./gen-run";
import type { GenRunTarget } from "./gen-run-snapshot";
import { genOutcomeFromSnapshot } from "./gen-run-snapshot";
import { STDOUT_TRUNCATION_MARKER } from "@/lib/runs/bounded-stdout";
import { DEFAULT_RETENTION_TTL_MS } from "@/lib/runs/run-ownership";

/**
 * The generation pipeline the default runner calls. Every other test injects
 * a runner of its own; these stand in for the two operations, so what the
 * default runner hands them is observable without spawning anything.
 */
const pipeline = vi.hoisted(() => ({
  generatePage: vi.fn(),
  regeneratePage: vi.fn(),
}));
vi.mock("./generate-page", () => ({ generatePage: pipeline.generatePage }));
vi.mock("./regenerate-page", () => ({ regeneratePage: pipeline.regeneratePage }));

const PROJECT = "/repo";

const agent: Agent = {
  id: "fake",
  version: "1",
  model: "model",
  effort: "medium",
  toolChannel: null,
  invoke: vi.fn(),
};

const target: GenRunTarget = {
  topic: "Routing map",
  type: "module",
  overwriteSlug: null,
  reformat: false,
  provenance: "outline",
};

function input(overrides: Partial<StartGenRunInput> = {}): StartGenRunInput {
  return {
    cwd: PROJECT,
    wikiDir: "/repo/.codewiki",
    agent,
    target,
    authority: "human",
    ...overrides,
  };
}

/** A runner whose completion and event emission the test drives by hand. */
function controllableRunner() {
  let emit!: (event: GenEvent) => void;
  let finish!: () => void;
  let fail!: (error: Error) => void;
  let signal!: AbortSignal;
  let announceStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    announceStarted = resolve;
  });
  const runner = vi.fn(
    (
      _input: StartGenRunInput,
      hooks: { abortSignal: AbortSignal; onEvent: (event: GenEvent) => void },
    ) => {
      emit = hooks.onEvent;
      signal = hooks.abortSignal;
      announceStarted();
      return new Promise<void>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      });
    },
  );
  return {
    runner,
    started,
    emit: (event: GenEvent) => emit(event),
    finish: () => finish(),
    fail: (error: Error) => fail(error),
    signal: () => signal,
  };
}

const doneEvent: GenEvent = {
  kind: "done",
  slug: "routing-map",
  path: "/repo/.codewiki/routing-map.mdx",
  attempts: 1,
  url: "/wiki/routing-map",
};

afterEach(() => {
  clearGenRuns();
  pipeline.generatePage.mockReset();
  pipeline.regeneratePage.mockReset();
});

describe("process-owned generation runs", () => {
  it("returns immediately and keeps a pollable snapshot while the agent works", async () => {
    const driver = controllableRunner();
    const started = startGenRun(input(), { runner: driver.runner });

    expect(started).toMatchObject({
      ok: true,
      snapshot: {
        phase: "running",
        projectPath: PROJECT,
        target: { topic: "Routing map" },
        agent: { id: "fake", model: "model", effort: "medium" },
        progress: { phase: "spawning" },
      },
    });

    await driver.started;
    driver.emit({ kind: "phase", phase: "agent-running" });
    driver.emit({ kind: "agent-stdout", data: "reading src/lib\n" });

    // This is the reattach a navigated-away client performs.
    const reattached = getGenRun(PROJECT);
    expect(reattached).toMatchObject({
      phase: "running",
      progress: { phase: "agent-running", stdout: "reading src/lib\n" },
    });

    driver.emit(doneEvent);
    driver.finish();

    await vi.waitFor(() => expect(getGenRun(PROJECT)?.phase).toBe("complete"));
    expect(getGenRun(PROJECT)?.progress).toMatchObject({
      phase: "done",
      result: { slug: "routing-map", url: "/wiki/routing-map", attempts: 1 },
    });
  });

  it("refuses a concurrent start and hands back the in-flight snapshot", async () => {
    const driver = controllableRunner();
    const first = startGenRun(input(), { runner: driver.runner });
    await driver.started;

    const second = startGenRun(
      input({ target: { ...target, topic: "Something else" } }),
      { runner: vi.fn() },
    );

    expect(second.ok).toBe(false);
    expect(second.snapshot.id).toBe(first.snapshot.id);
    expect(second.snapshot.target.topic).toBe("Routing map");
  });

  it("cancels through the store, not through a dropped request", async () => {
    const driver = controllableRunner();
    startGenRun(input(), { runner: driver.runner });
    await driver.started;

    expect(driver.signal().aborted).toBe(false);
    expect(cancelGenRun(PROJECT)?.phase).toBe("cancelling");
    expect(driver.signal().aborted).toBe(true);

    driver.finish();
    await vi.waitFor(() => expect(getGenRun(PROJECT)?.phase).toBe("cancelled"));
  });

  it("reports an error event even when the pipeline resolves normally", async () => {
    const driver = controllableRunner();
    startGenRun(input(), { runner: driver.runner });
    await driver.started;

    driver.emit({ kind: "error", phase: "validating", errors: ["Unknown component"] });
    driver.finish();

    await vi.waitFor(() => expect(getGenRun(PROJECT)?.phase).toBe("error"));
    const snapshot = getGenRun(PROJECT)!;
    expect(snapshot.error).toBe("Unknown component");
    expect(snapshot.progress).toMatchObject({
      phase: "error",
      errorMessage: "Unknown component",
      validationErrors: ["Unknown component"],
    });
  });

  it("surfaces a thrown pipeline failure", async () => {
    const driver = controllableRunner();
    startGenRun(input(), { runner: driver.runner });
    await driver.started;

    driver.fail(new Error("agent not on PATH"));

    await vi.waitFor(() => expect(getGenRun(PROJECT)?.phase).toBe("error"));
    expect(getGenRun(PROJECT)).toMatchObject({
      error: "agent not on PATH",
      progress: { phase: "error", errorMessage: "agent not on PATH" },
    });
  });

  it("bounds retained agent output so a long run cannot grow the snapshot", async () => {
    const driver = controllableRunner();
    startGenRun(input(), { runner: driver.runner });
    await driver.started;

    const chunk = "x".repeat(8 * 1024);
    for (let i = 0; i < 16; i++) driver.emit({ kind: "agent-stdout", data: chunk });

    const stdout = getGenRun(PROJECT)!.progress.stdout;
    expect(Buffer.byteLength(stdout, "utf8")).toBeLessThanOrEqual(GEN_RUN_STDOUT_BYTES);
    expect(stdout.startsWith(STDOUT_TRUNCATION_MARKER)).toBe(true);
    // One marker, not one per append.
    expect(stdout.split(STDOUT_TRUNCATION_MARKER)).toHaveLength(2);
  });

  it("drops events from a run that was superseded", async () => {
    const first = controllableRunner();
    startGenRun(input(), { runner: first.runner });
    await first.started;
    first.emit({ kind: "agent-stdout", data: "from the old run\n" });
    first.finish();
    await vi.waitFor(() => expect(getGenRun(PROJECT)?.phase).toBe("complete"));

    const second = controllableRunner();
    startGenRun(input(), { runner: second.runner });
    await second.started;

    first.emit({ kind: "agent-stdout", data: "late write\n" });

    expect(getGenRun(PROJECT)?.progress.stdout).toBe("");
  });

  it("threads the run's authority into the regeneration it starts, and marks a checkout refusal", async () => {
    // Monotone capture refused the regeneration before its Agent was paid
    // (ADR-0059): the pipeline emits the refusal and returns normally.
    const refusal: CheckoutRemedyRefusal = {
      code: "checkout-behind",
      remedy: "pull",
      values: ["c2c2c2c2c2c2"],
      readAt: null,
      message: "This Page holds evidence newer than c1c1c1c1c1c1. Pull main. Nothing was written.",
    };
    pipeline.regeneratePage.mockImplementationOnce(async (opts: GenerateOptions) => {
      opts.onEvent?.({ kind: "error", phase: "checkout", message: refusal.message, refusal });
      return { ok: false, phase: "checkout", refusal, errors: [], attempts: 0, message: refusal.message };
    });

    startGenRun(
      input({
        authority: "direct",
        target: { ...target, overwriteSlug: "routing-map" },
      }),
    );

    await vi.waitFor(() => expect(getGenRun(PROJECT)?.phase).toBe("error"));
    expect(pipeline.regeneratePage).toHaveBeenCalledWith(
      expect.objectContaining({ authority: "direct", slug: "routing-map" }),
    );
    expect(pipeline.generatePage).not.toHaveBeenCalled();
    const snapshot = getGenRun(PROJECT)!;
    // The run is marked with the refusal's own wording, and keeps the refusal.
    expect(snapshot.error).toBe(refusal.message);
    expect(snapshot.progress).toMatchObject({
      phase: "error",
      errorMessage: refusal.message,
      refusal,
    });
    expect(genOutcomeFromSnapshot(snapshot)).toEqual({
      ok: false,
      cancelled: false,
      message: refusal.message,
      refusal,
    });
  });

  it("threads the run's authority into a fresh generation", async () => {
    pipeline.generatePage.mockImplementationOnce(async () => ({ ok: true }));

    startGenRun(input({ authority: "unattended" }));

    await vi.waitFor(() => expect(getGenRun(PROJECT)?.phase).not.toBe("running"));
    expect(pipeline.generatePage).toHaveBeenCalledWith(
      expect.objectContaining({ authority: "unattended", topic: "Routing map" }),
    );
    expect(pipeline.regeneratePage).not.toHaveBeenCalled();
  });

  it("threads a Missing-evidence confirmation to whichever operation runs, so a create refuses it rather than drop it", async () => {
    const confirmation = { shas: ["abc1234"], readAt: 1_700_000_000_000 };
    pipeline.regeneratePage.mockImplementationOnce(async () => ({ ok: true }));
    startGenRun(input({ confirmation, target: { ...target, overwriteSlug: "routing-map" } }));
    await vi.waitFor(() => expect(getGenRun(PROJECT)?.phase).not.toBe("running"));
    expect(pipeline.regeneratePage).toHaveBeenCalledWith(
      expect.objectContaining({ slug: "routing-map", confirmation }),
    );

    clearGenRuns();
    pipeline.generatePage.mockImplementationOnce(async () => ({ ok: true }));
    startGenRun(input({ confirmation }));
    await vi.waitFor(() => expect(getGenRun(PROJECT)?.phase).not.toBe("running"));
    // generatePage owns the refusal (confirmationMisuseMessage); the runner
    // only has to hand the confirmation over.
    expect(pipeline.generatePage).toHaveBeenCalledWith(expect.objectContaining({ confirmation }));
  });

  it("evicts a terminal snapshot once its retention window passes", async () => {
    let clock = 1_000_000;
    const driver = controllableRunner();
    startGenRun(input(), { runner: driver.runner, now: () => clock });
    await driver.started;
    driver.emit(doneEvent);
    driver.finish();
    await vi.waitFor(() => expect(getGenRun(PROJECT)?.phase).toBe("complete"));

    clock += DEFAULT_RETENTION_TTL_MS - 1;
    expect(getGenRun(PROJECT)).not.toBeNull();

    clock += 2;
    expect(getGenRun(PROJECT)).toBeNull();
  });
});
