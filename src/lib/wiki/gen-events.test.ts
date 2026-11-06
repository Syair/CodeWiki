import { describe, expect, it } from "vitest";
import type { CheckoutRemedyRefusal } from "./checkout-refusal";
import {
  GEN_PHASE_LABELS,
  INITIAL_GEN_PROGRESS,
  genErrorMessage,
  genEventRefusal,
  reduceGenEvent,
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
