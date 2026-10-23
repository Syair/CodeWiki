import { describe, expect, it } from "vitest";
import { AGENT_PREFERENCES_STORAGE_KEY } from "@/lib/agents/preferences";
import type { CheckoutRemedyRefusal } from "@/lib/wiki/publish/checkout-refusal";
import {
  GEN_PHASE_LABELS,
  INITIAL_GEN_PROGRESS,
  genErrorMessage,
  genEventRefusal,
  readGenEvents,
  reduceGenEvent,
  resolveGenerationRequest,
  runGeneration,
  type GenEvent,
} from "./gen-events";

/** A regeneration Monotone capture refused before its Agent was paid (ADR-0059). */
const REFUSAL: CheckoutRemedyRefusal = {
  code: "checkout-behind",
  remedy: "pull",
  values: ["c2c2c2c2c2c2"],
  readAt: null,
  message: "This Page holds evidence newer than c1c1c1c1c1c1. Pull main. Nothing was written.",
};

/** A response body delivering the given chunks — chunk boundaries are the
 * whole point, so callers control them explicitly. */
function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
}

const frame = (ev: object) => `data: ${JSON.stringify(ev)}\n\n`;

async function collect(body: ReadableStream<Uint8Array>): Promise<GenEvent[]> {
  const out: GenEvent[] = [];
  for await (const ev of readGenEvents(body)) out.push(ev);
  return out;
}

describe("readGenEvents", () => {
  it("parses data: frames, including ones split across chunks", async () => {
    const whole = frame({ kind: "phase", phase: "spawning" });
    const split = frame({ kind: "agent-stdout", data: "hello" });
    const events = await collect(
      streamOf(whole + split.slice(0, 12), split.slice(12)),
    );
    expect(events).toEqual([
      { kind: "phase", phase: "spawning" },
      { kind: "agent-stdout", data: "hello" },
    ]);
  });

  it("skips malformed frames instead of killing the stream", async () => {
    const events = await collect(
      streamOf(
        frame({ kind: "phase", phase: "writing" }),
        "data: {not json\n\n",
        frame({ kind: "done", slug: "s", path: "p", url: "/wiki/s", attempts: 1 }),
      ),
    );
    expect(events.map((e) => e.kind)).toEqual(["phase", "done"]);
  });

  it("flushes a final frame that has no trailing blank line", async () => {
    const tail = `data: ${JSON.stringify({ kind: "cancelled" })}`;
    const events = await collect(streamOf(tail));
    expect(events).toEqual([{ kind: "cancelled" }]);
  });
});

describe("runGeneration", () => {
  const respond = (...chunks: string[]) =>
    (async () => new Response(streamOf(...chunks), { status: 200 })) as unknown as typeof fetch;

  it("folds a done event into ok, tapping onEvent along the way", async () => {
    const seen: string[] = [];
    const outcome = await runGeneration(
      { agentId: "claude", topic: "T" },
      {
        fetchImpl: respond(
          frame({ kind: "phase", phase: "spawning" }),
          frame({ kind: "done", slug: "t", path: "p", url: "/wiki/t", attempts: 2 }),
        ),
        onEvent: (ev) => seen.push(ev.kind),
      },
    );
    expect(outcome).toEqual({
      ok: true,
      slug: "t",
      url: "/wiki/t",
      attempts: 2,
      autoFiledUnder: null,
    });
    expect(seen).toEqual(["phase", "done"]);
  });

  it("applies the requested feature profile when a surface omits model and effort", async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const values = new Map([
      [
        AGENT_PREFERENCES_STORAGE_KEY,
        JSON.stringify({
          version: 3,
          profiles: {
            planning: {
              agentId: "claude",
              models: { claude: "opus" },
              efforts: { claude: { opus: "high" } },
            },
            generation: {
              agentId: "claude",
              models: { claude: "sonnet" },
              efforts: { claude: { sonnet: "medium" } },
            },
            maintenance: {
              agentId: "claude",
              models: { claude: "opus" },
              efforts: { claude: { opus: "low" } },
            },
          },
        }),
      ],
    ]);
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      },
    });

    let sent: Record<string, unknown> = {};
    try {
      await runGeneration(
        { agentId: "claude", profile: "maintenance", topic: "T" },
        {
          fetchImpl: (async (_input, init) => {
            sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
            return new Response(
              streamOf(
                frame({
                  kind: "done",
                  slug: "t",
                  path: "p",
                  url: "/wiki/t",
                  attempts: 1,
                }),
              ),
              { status: 200 },
            );
          }) as typeof fetch,
        },
      );
    } finally {
      if (original) Object.defineProperty(globalThis, "localStorage", original);
      else delete (globalThis as { localStorage?: Storage }).localStorage;
    }

    expect(sent).toMatchObject({
      agentId: "claude",
      profile: "maintenance",
      model: "opus",
      effort: "low",
    });
  });

  it("keeps an explicit CLI default frozen for the run", () => {
    expect(resolveGenerationRequest({ agentId: "claude", model: "" })).toEqual({
      agentId: "claude",
      model: "",
      effort: "",
    });
  });

  it("folds an error event with the shared message derivation", async () => {
    const outcome = await runGeneration(
      { agentId: "claude", topic: "T" },
      {
        fetchImpl: respond(
          frame({ kind: "error", phase: "validation", errors: ["a", "b"] }),
        ),
      },
    );
    expect(outcome).toEqual({ ok: false, cancelled: false, message: "a; b" });
  });

  it("carries a checkout refusal onto the outcome (ADR-0059)", async () => {
    const outcome = await runGeneration(
      { agentId: "claude", topic: "T", overwriteSlug: "t" },
      {
        fetchImpl: respond(
          frame({ kind: "error", phase: "checkout", message: REFUSAL.message, refusal: REFUSAL }),
        ),
      },
    );
    expect(outcome).toEqual({
      ok: false,
      cancelled: false,
      message: REFUSAL.message,
      refusal: REFUSAL,
    });
  });

  it("returns the response text on an HTTP failure", async () => {
    const outcome = await runGeneration(
      { agentId: "claude", topic: "T" },
      {
        fetchImpl: (async () =>
          new Response("Unknown agentId", { status: 404 })) as unknown as typeof fetch,
      },
    );
    expect(outcome).toEqual({
      ok: false,
      cancelled: false,
      message: "Unknown agentId",
    });
  });

  it("maps a cancelled event and an AbortError to cancelled outcomes", async () => {
    const viaEvent = await runGeneration(
      { agentId: "claude", topic: "T" },
      { fetchImpl: respond(frame({ kind: "cancelled" })) },
    );
    expect(viaEvent).toMatchObject({ ok: false, cancelled: true });

    const abortErr = Object.assign(new Error("aborted"), { name: "AbortError" });
    const viaSignal = await runGeneration(
      { agentId: "claude", topic: "T" },
      { fetchImpl: (async () => { throw abortErr; }) as unknown as typeof fetch },
    );
    expect(viaSignal).toMatchObject({ ok: false, cancelled: true });
  });

  it("never resolves ok when the stream ends without a terminal event", async () => {
    const outcome = await runGeneration(
      { agentId: "claude", topic: "T" },
      { fetchImpl: respond(frame({ kind: "phase", phase: "agent-running" })) },
    );
    expect(outcome).toMatchObject({ ok: false, cancelled: false });
  });
});

describe("reduceGenEvent", () => {
  const run = (events: GenEvent[]) =>
    events.reduce(reduceGenEvent, INITIAL_GEN_PROGRESS);

  it("walks a full successful run", () => {
    const p = run([
      {
        kind: "start",
        agentId: "claude",
        agentModel: "sonnet",
        agentEffort: "medium",
        topic: "T",
        type: null,
        cwd: "/x",
        generatedAtSha: "abc",
      },
      { kind: "phase", phase: "spawning" },
      { kind: "agent-stdout", data: "reading…" },
      { kind: "validation-error", attempt: 1, errors: ["bad title"] },
      { kind: "agent-stdout", data: "retrying" },
      { kind: "phase", phase: "writing" },
      { kind: "done", slug: "t", path: "p", url: "/wiki/t", attempts: 2, autoFiledUnder: { title: "Auth", slug: "auth" } },
    ]);
    expect(p.phase).toBe("done");
    expect(p.attempts).toBe(2);
    expect(p.stdout).toContain("--- retry 2 ---");
    expect(p.runAgent).toEqual({
      id: "claude",
      model: "sonnet",
      effort: "medium",
    });
    expect(p.result).toEqual({
      slug: "t",
      url: "/wiki/t",
      attempts: 2,
      autoFiledUnder: { title: "Auth", slug: "auth" },
    });
  });

  it("derives the error message and keeps validation errors visible", () => {
    const p = run([
      { kind: "error", phase: "validation", errors: ["x"] },
    ]);
    expect(p.phase).toBe("error");
    expect(p.errorMessage).toBe("x");
    expect(p.validationErrors).toEqual(["x"]);
    expect(p.refusal).toBeNull();
  });

  it("keeps a checkout refusal on the progress, and drops one it cannot name", () => {
    const refused = run([
      { kind: "error", phase: "checkout", message: REFUSAL.message, refusal: REFUSAL },
    ]);
    expect(refused).toMatchObject({ phase: "error", errorMessage: REFUSAL.message, refusal: REFUSAL });

    // Wire data is untrusted: a code no surface can branch on is not carried.
    const unknown = run([
      {
        kind: "error",
        phase: "checkout",
        message: "m",
        refusal: { ...REFUSAL, code: "rewritten-history" } as never,
      },
    ]);
    expect(unknown).toMatchObject({ phase: "error", errorMessage: "m", refusal: null });
    expect(genEventRefusal({ kind: "error", phase: "checkout", refusal: "pull" as never })).toBeNull();
  });

  it("carries a wire refusal only when every field has its declared shape", () => {
    const refusalOf = (refusal: unknown) =>
      genEventRefusal({ kind: "error", phase: "checkout", refusal: refusal as never });
    const missing: CheckoutRemedyRefusal = {
      code: "evidence-missing",
      remedy: "fetch-then-confirm",
      values: ["f00df00df00d"],
      readAt: Date.parse("2026-07-24T04:00:00.000Z"),
      message: "This Page holds evidence this code clone lacks. Nothing was written.",
    };
    expect(refusalOf(missing)).toEqual(missing);
    // Only the declared fields travel on.
    expect(refusalOf({ ...REFUSAL, extra: "x" })).toEqual(REFUSAL);

    // A Missing-evidence confirmation answers readAt: one left out, or sent
    // as anything but a finite number, never reads as "no read time".
    const noReadAt: Partial<CheckoutRemedyRefusal> = { ...missing };
    delete noReadAt.readAt;
    expect(refusalOf(noReadAt)).toBeNull();
    expect(refusalOf({ ...missing, readAt: "1784865600000" })).toBeNull();
    expect(refusalOf({ ...missing, readAt: Number.NaN })).toBeNull();
    // A remedy no surface can name, or none at all: every refusal names one
    // since the Missing-evidence confirmation shipped with fetch-then-confirm.
    expect(refusalOf({ ...REFUSAL, remedy: "rebase" })).toBeNull();
    expect(refusalOf({ ...missing, remedy: null })).toBeNull();
    const noRemedy: Partial<CheckoutRemedyRefusal> = { ...REFUSAL };
    delete noRemedy.remedy;
    expect(refusalOf(noRemedy)).toBeNull();
    // Values are the Page's stored strings, never anything else.
    expect(refusalOf({ ...REFUSAL, values: [1] })).toBeNull();
    expect(refusalOf({ ...REFUSAL, values: "c2c2c2c2c2c2" })).toBeNull();
    expect(refusalOf({ ...REFUSAL, message: undefined })).toBeNull();
  });

  it("resets on cancelled and ignores unknown wire phases", () => {
    expect(
      run([{ kind: "agent-stdout", data: "x" }, { kind: "cancelled" }]),
    ).toEqual(INITIAL_GEN_PROGRESS);
    const p = run([
      { kind: "phase", phase: "bogus" as never },
    ]);
    expect(p.phase).toBe("idle");
  });

  it("labels every ui phase", () => {
    // A phase without a label renders as undefined in the modal footer.
    for (const label of Object.values(GEN_PHASE_LABELS)) {
      expect(label).toBeTruthy();
    }
  });
});

describe("genErrorMessage", () => {
  it("prefers message, then errors, then the phase", () => {
    expect(genErrorMessage({ kind: "error", phase: "git", message: "m" })).toBe("m");
    expect(genErrorMessage({ kind: "error", phase: "git", errors: ["a"] })).toBe("a");
    expect(genErrorMessage({ kind: "error", phase: "git" })).toBe(
      "Failed in phase git",
    );
  });
});
