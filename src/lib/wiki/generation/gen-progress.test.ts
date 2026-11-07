import { describe, expect, it } from "vitest";
import { STDOUT_TRUNCATION_MARKER } from "@/lib/runs/bounded-stdout";
import { INITIAL_GEN_PROGRESS, type GenEvent } from "./gen-events";
import { GEN_RUN_STDOUT_BYTES, reduceGenEvent } from "./gen-progress";

const appends: [GenEvent, string][] = [
  [{ kind: "agent-stdout", data: "new output 🦊" }, "new output 🦊"],
  [{ kind: "agent-stderr", data: "new error 🦊" }, "new error 🦊"],
  [{ kind: "timing", stage: "validation", attempt: 2, durationMs: 12 }, "\n[timing: validation attempt=2 12ms]\n"],
  [{ kind: "validation-error", attempt: 2, errors: ["bad reference"] }, "\n--- retry 3 ---\n"],
];

describe("retained generation progress", () => {
  it.each(appends)("bounds every append event: %j", (event, suffix) => {
    const initial = reduceGenEvent(INITIAL_GEN_PROGRESS, {
      kind: "agent-stdout", data: "🦊".repeat(GEN_RUN_STDOUT_BYTES),
    });
    const next = reduceGenEvent(initial, event);
    expect(Buffer.byteLength(next.stdout, "utf8")).toBeLessThanOrEqual(GEN_RUN_STDOUT_BYTES);
    expect(next.stdout.startsWith(STDOUT_TRUNCATION_MARKER)).toBe(true);
    expect(next.stdout.split(STDOUT_TRUNCATION_MARKER)).toHaveLength(2);
    expect(next.stdout.endsWith(suffix)).toBe(true);
    expect(next.stdout).not.toContain("\uFFFD");
  });

  it("cancellation clears a truncated log and a new append starts clean", () => {
    const truncated = reduceGenEvent(INITIAL_GEN_PROGRESS, { kind: "agent-stderr", data: "x".repeat(GEN_RUN_STDOUT_BYTES * 2) });
    const cancelled = reduceGenEvent(truncated, { kind: "cancelled" });
    expect(cancelled).toEqual(INITIAL_GEN_PROGRESS);
    expect(reduceGenEvent(cancelled, { kind: "agent-stdout", data: "fresh" }).stdout).toBe("fresh");
  });
});
